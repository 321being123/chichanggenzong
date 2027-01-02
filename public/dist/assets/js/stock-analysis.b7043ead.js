// 股票分析 View（批次4：View／Presenter 分离）。
// 职责：只做渲染与表单读写，并把用户操作上报给全局入口；取数、状态与请求序号在 presenters/stock-analysis-presenter.js。
// 约定：本文件不直接发请求（静态门禁 frontend_api_client 校验），也不决定何时采集。

var stockAnalysisHelpTexts = {
  '滚动市盈率':'当前总市值 ÷ 最近12个月归母净利润。',
  '静态市盈率':'当前总市值 ÷ 最新完整年报归母净利润。',
  '动态市盈率':'当前总市值 ÷ 最新业绩预告归母净利润区间中值。',
  '三年平均市盈率':'当前总市值 ÷ 最近三个完整年度归母净利润均值。',
  '市净率':'当前总市值 ÷ 最新归母净资产。',
  '扣除商誉市净率':'当前总市值 ÷（最新归母净资产－商誉）。',
  '股息率':'最近12个月税前现金分红 ÷ 当前总市值。',
  '分红率':'最新年度现金分红 ÷ 最新年度归母净利润。',
  '累计分红率':'历史累计现金分红 ÷ 历史累计归母净利润。',
  '平均股息率':'累计分红率 × 最近12个月归母净利润 ÷ 当前总市值。',
  'ROE':'最新完整年度归母净利润 ÷ 平均归母净资产；优先使用数据源财务指标。',
  'ROA':'最新完整年度归母净利润 ÷ 平均总资产；优先使用数据源财务指标。',
  '上市至今年化收益率':'（当前前复权股价 ÷ 上市初期前复权股价）的持有年限次方根－1。',
  '总市值':'当前股价 × 总股本。',
  'A股市值':'当前A股股价 × A股总股本。',
  '流通市值':'当前股价 × 流通股本。',
  '自由流通市值':'当前股价 × 自由流通股本。',
  '最近十年持续盈利':'检查最近十个完整年度的归母净利润是否每年都大于0。',
  '最近十年持续现金分红':'检查最近十个完整年度是否每年都有已实施的现金分红。',
  '十年三年均值增长':'（近期三年归母净利润均值－十年前三年归母净利润均值）÷ 十年前三年归母净利润均值。',
  '最新报告期归母同比':'（本期归母净利润－上年同期归母净利润）÷ 上年同期归母净利润绝对值。',
  '最新报告期扣非同比':'（本期扣非净利润－上年同期扣非净利润）÷ 上年同期扣非净利润绝对值。',
  '净现金安全额':'货币资金＋交易性金融资产－有息负债。',
  '利息保障倍数':'息税前利润（EBIT）÷ 利息费用。',
  '市值 / 总负债':'当前总市值 ÷ 最新总负债。',
  '最近一年自由现金流':'最近完整年度经营现金流－资本开支。',
  '近三年平均自由现金流':'最近三个完整年度自由现金流的算术平均值。',
  '近五年平均自由现金流':'最近五个完整年度自由现金流的算术平均值。'
};
function analysisHelp(label, help) {
  return help ? '<span class="analysis-help" tabindex="0" data-help="'+escapeHtml(help)+'">'+escapeHtml(label)+'</span>' : escapeHtml(label);
}
function stockAnalysisLabelHelp(label) {
  if (stockAnalysisHelpTexts[label]) return stockAnalysisHelpTexts[label];
  if (/^(归母|扣非)净利润近(3|5|10)年$/.test(label)) return '起止年度均为正数时按年化复合增速计算；存在亏损或扭亏时改用累计变动幅度（(期末 − 期初) ÷ |期初|，非年化）。';
  if (/^近(三|五)年平均经营现金流$/.test(label)) return '对应最近三个或五个完整年度经营现金流的算术平均值。';
  return '';
}
(function(){
  // 全站已由 public/shared/mobile-ui.js 的 AppTooltip 统一接管 .analysis-help，避免重复绑定。
  if (window.AppTooltip) return;
  var tip;
  function hide(){if(tip)tip.style.display='none'}
  function show(target,x,y){if(!tip){tip=document.createElement('div');tip.className='analysis-help-tooltip app-tooltip';document.body.appendChild(tip)}tip.textContent=target.getAttribute('data-help')||'';tip.style.display='block';var left=Math.min(x+12,window.innerWidth-tip.offsetWidth-8),top=y-tip.offsetHeight-12;if(top<8)top=Math.min(y+18,window.innerHeight-tip.offsetHeight-8);tip.style.left=Math.max(8,left)+'px';tip.style.top=Math.max(8,top)+'px'}
  document.addEventListener('mouseover',function(e){if(window.AppTooltip)return;var target=e.target.closest&&e.target.closest('.analysis-help');if(target)show(target,e.clientX,e.clientY)});
  document.addEventListener('mousemove',function(e){if(window.AppTooltip)return;var target=e.target.closest&&e.target.closest('.analysis-help');if(target)show(target,e.clientX,e.clientY)});
  document.addEventListener('click',function(e){if(window.AppTooltip)return;var target=e.target.closest&&e.target.closest('.analysis-help');if(target)show(target,e.clientX,e.clientY);else hide()});
  document.addEventListener('scroll',hide,true);
  document.addEventListener('mouseout',function(e){if(window.AppTooltip)return;if(e.target.closest&&e.target.closest('.analysis-help'))hide()});
  document.addEventListener('focusin',function(e){if(window.AppTooltip)return;if(e.target.classList&&e.target.classList.contains('analysis-help')){var r=e.target.getBoundingClientRect();show(e.target,r.left,r.top)}});
  document.addEventListener('focusout',function(e){if(window.AppTooltip)return;if(e.target.classList&&e.target.classList.contains('analysis-help'))hide()});
})();

function stockAnalysisNumber(value, digits) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '--';
  // 分组位数跟随个人中心「金额显示设置」（线上反馈 #130），去尾零保持原显示位数
  return fmtGroupedNumber(value, digits == null ? 2 : digits, { trimZeros: true });
}
function stockAnalysisMoney(value, currency) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '--';
  var n = Number(value), abs = Math.abs(n), unit = ({CNY:'元',HKD:'港元',USD:'美元',AUD:'澳元',SGD:'新加坡元'})[currency] || (currency ? currency : '元');
  if (abs >= 1e8) return stockAnalysisNumber(n / 1e8, 2) + '亿' + unit;
  if (abs >= 1e4) return stockAnalysisNumber(n / 1e4, 2) + '万' + unit;
  return stockAnalysisNumber(n, 2) + unit;
}
// 港股/美股金额按交易币种直接展示，不再强制折算人民币；显示层只读后端给的币种元数据。
function stockAnalysisCurrencyName(code) {
  return ({CNY:'人民币',HKD:'港元',USD:'美元',AUD:'澳元',SGD:'新加坡元'})[String(code || '').toUpperCase()] || String(code || '');
}
function stockAnalysisCurrencyLabel(code) {
  var key = String(code || '').toUpperCase();
  return key ? stockAnalysisCurrencyName(key) + ' (' + key + ')' : '';
}
function stockAnalysisCurrencyNote(display) {
  display = display || {};
  if (display.currency_note) return display.currency_note;
  var market = String(display.currency || '').toUpperCase();
  var report = String(display.report_currency || '').toUpperCase();
  if (!market) return '';
  return report && report !== market
    ? '交易币种：' + stockAnalysisCurrencyLabel(market) + '；财报币种：' + stockAnalysisCurrencyLabel(report)
    : '交易与财报币种：' + stockAnalysisCurrencyLabel(market);
}
function stockAnalysisPercent(value) {
  return value === null || value === undefined || !Number.isFinite(Number(value)) ? '--' : stockAnalysisNumber(Number(value) * 100, 2) + '%';
}
function stockAnalysisDate(value) {
  var text=String(value||'').replace(/-/g,'').slice(0,8);
  return /^\d{8}$/.test(text)?text.slice(0,4)+'-'+text.slice(4,6)+'-'+text.slice(6,8):'--';
}
function stockAnalysisFormatReason(reason) {
  var map = {
    goodwill_not_disclosed_treated_as_zero: '已核验资产负债表已请求商誉且完整，来源未披露按 0 处理',
    goodwill_not_collected: '尚未采集商誉科目，暂不计算扣除商誉市净率',
    source_batch_incomplete: '资产负债表采集批次不完整，暂不计算',
    dividend_coverage_unverified: '尚未完成分红采集核验，无法区分零分红与未采集',
    verified_zero_dividend: '已核验完整分红记录，该期无现金分红',
    latest_annual_loss_zero_dividend: '最近年报亏损且无现金分红，分红率按 0% 计',
    verified_zero_dividend_on_loss: '已核验完整分红记录，亏损年度无现金分红，按 0% 计',
    cumulative_loss_zero_dividend: '历史累计亏损且无现金分红，按 0% 计',
    non_positive_ttm_profit_zero_yield: '最近12个月利润为负，平均股息率按 0% 计',
    zero_cumulative_payout: '累计分红率为 0，平均股息率按 0% 计',
    source_reported: '直接采用来源年报披露的分红金额/分红率',
    source_reported_partial_years: '直接采用来源年报披露的分红金额/分红率（仅覆盖已有年报年份）',
    net_cash_unavailable: '缺少可用于计算净现金的现金或负债科目',
    interest_debt_not_disclosed_treated_as_zero: '来源未披露有息负债，已核验完整报表后按 0 计',
    interest_debt_not_collected: '尚未采集有息负债科目，暂不计算净现金安全额',
    no_interest_expense: '利息支出为 0，不适用利息保障倍数',
    interest_or_profit_not_disclosed: '来源未披露利润总额或利息支出，暂不计算利息保障倍数',
    missing_balance_sheet: '缺少有效资产负债表',
    capex_not_disclosed: '港股官方现金流未披露资本开支，自由现金流不可计算',
    capex_or_operating_missing: '缺少经营现金流或资本开支，自由现金流不可计算',
    latest_annual_loss_or_missing: '缺少有效年报利润，暂不计算',
    missing_adj_factor: '缺少复权因子，暂不计算区间年化收益率',
    insufficient_price_history: '有效复权行情不足 30 天，暂不计算年化收益率',
    history_shorter_than_listing: '本地复权行情起始晚于上市日，展示区间年化收益率',
    fx_rate_missing: '缺少对应外币汇率，暂不折算',
    missing_annual_report: '缺少有效年报数据',
    insufficient_3y_annual_reports: '连续三年完整年报不足',
    source_currency_unverified: '报表币种尚未核验',
  };
  return map[reason] || reason || '';
}
function stockAnalysisMetric(label, value, note, negative, reason) {
  var cls = negative ? ' class="stock-analysis-negative"' : '';
  var reasonText = reason ? stockAnalysisFormatReason(reason) : '';
  var detailHtml = reasonText
    ? '<details class="metric-reason-details"><summary class="metric-reason-trigger">' + (value === '--' ? '缺数原因' : '口径说明') + '</summary><div class="metric-reason-body">' + escapeHtml(reasonText) + '</div></details>'
    : '';
  return '<div class="stock-analysis-metric"><span>' + analysisHelp(label, stockAnalysisLabelHelp(label)) + '</span><strong' + cls + '>' + escapeHtml(String(value)) + '</strong>' +
    (note ? '<small>' + escapeHtml(note) + '</small>' : '') + detailHtml + '</div>';
}
// View 对外入口（批次4）：Presenter 只调这些函数改界面，自己不碰 DOM。
function stockAnalysisApplyRefreshAvailability(signedIn) {
  var refresh = document.getElementById('stock-analysis-refresh');
  if (!refresh) return;
  refresh.disabled = !signedIn;
  refresh.title = signedIn ? '刷新分析数据' : '登录后可刷新数据';
}

function stockAnalysisSetRefreshButton(busy, text) {
  var button = document.getElementById('stock-analysis-refresh');
  if (!button) return;
  button.disabled = !!busy;
  button.textContent = text;
}

function stockAnalysisApplyRemoveVisibility(visible) {
  var remove = document.getElementById('stock-analysis-remove');
  if (!remove) return;
  remove.classList.remove('js-hidden');
  remove.style.display = visible ? '' : 'none';
}

function stockAnalysisShowContent(visible) {
  var el = document.getElementById('stock-analysis-content');
  if (el) el.style.display = visible ? '' : 'none';
}

// 下拉选项的 value 是纯证券代码（A股 6 位、港股 5 位），去除市场后缀，避免港股 00700.HK 被截成 00700.。
function stockAnalysisSelectOption(tsCode) {
  var select = document.getElementById('security-analysis-select');
  if (select) select.value = String(tsCode || '').trim().replace(/\.(SH|SZ|BJ|HK)$/i, '');
}

function stockAnalysisReadCodeInput() {
  var input = document.getElementById('stock-analysis-code');
  return ((input && input.value) || '').trim();
}

function stockAnalysisClearCodeInput() {
  var input = document.getElementById('stock-analysis-code');
  if (input) input.value = '';
}

function stockAnalysisSetMessage(text, error, ctx) {
  var el = document.getElementById((ctx === 'bond' ? 'bond-analysis-' : 'stock-analysis-') + 'message');
  if (!el) return;
  el.style.display = text ? 'block' : 'none';
  el.style.color = error ? '#b42318' : '#777';
  el.textContent = text || '';
}

function stockAnalysisRender(d) {
  stockAnalysisState.data = d; stockAnalysisSetMessage('');
  if (window.SiteTelemetry && window.SiteTelemetry.trackDetail) window.SiteTelemetry.trackDetail({ page_key: 'stock.analysis', module: 'stock', entry: 'analysis', detail_key: d.ts_code || stockAnalysisState.selected || 'stock', properties: { detail_type: 'stock' } });
  if (window.SiteTelemetry && typeof window.SiteTelemetry.trackAction === 'function') window.SiteTelemetry.trackAction('stock_detail_open', { page_key: 'stock.analysis', target_type: 'stock' });
  var bondContent = document.getElementById('bond-analysis-content'); if (bondContent) bondContent.style.display = 'none';
  var content = document.getElementById('stock-analysis-content'); if (content) content.style.display = 'block';
  var buEl=document.getElementById('bond-analysis-updated'); if(buEl) buEl.style.display='none';
  var suEl=document.getElementById('stock-analysis-updated'); if(suEl){suEl.classList.remove('js-hidden');suEl.style.display='';}
  var updated = document.getElementById('stock-analysis-updated');
  if (updated) {
    var baseUpdated = '数据日期：' + (d.as_of || '--') + (d.quote && d.quote.quote_time ? ' · 行情：' + String(d.quote.quote_time).replace('T',' ').slice(0,19) : '');
    var freshReasons = d.needs_refresh && d.freshness && Array.isArray(d.freshness.reasons) && d.freshness.reasons.length
      ? d.freshness.reasons.map(function (r) { return r.message; }).join('；')
      : '';
    updated.textContent = baseUpdated + (d.needs_refresh ? ' · 有更新可刷新' : '');
    updated.title = freshReasons || '';
  }
  var summary = document.getElementById('stock-analysis-summary');
  var display=d.display||{},industryInfo=d.industry_info||{},controller=d.actual_controller||{};
  var priceUnit=d.quote&&(d.quote.currency_name||d.quote.unit)||'元';
  var industryLabel=(industryInfo.level&&industryInfo.level!=='未标注级别'?(industryInfo.system||'')+industryInfo.level+' · ':'')+(industryInfo.name||d.industry||'--');
  var currencyNote = stockAnalysisCurrencyNote(display);
  if (summary) summary.innerHTML = '<strong>' + escapeHtml(d.name || d.ts_code) + '</strong><span>' + escapeHtml(d.ts_code || '') + '</span><span>当前价：' + escapeHtml(stockAnalysisNumber(d.quote && d.quote.price, 3)) + ' ' + escapeHtml(priceUnit) + '</span>' +
    (currencyNote ? '<span class="stock-analysis-currency">' + escapeHtml(currencyNote) + '</span>' : '');
  var v=d.valuation||{}, valuation=document.getElementById('stock-analysis-valuation');
  var report=d.latest_report||{},forecast=d.performance_forecast;
  var forecastValue=forecast?(forecast.type||'业绩预告'):'暂无有效业绩预告';
  var forecastNote=forecast?('报告期 '+stockAnalysisDate(forecast.end_date)+(forecast.profit_min!=null||forecast.profit_max!=null?' · 利润区间 '+stockAnalysisMoney(forecast.profit_min)+' 至 '+stockAnalysisMoney(forecast.profit_max):'')):'以最新已披露数据为准';
  function infoGroup(title,items){
    var filtered = (items || []).filter(Boolean);
    if (!filtered.length) return '';
    return '<div class="stock-analysis-info-group"><h4>'+escapeHtml(title)+'</h4><dl class="stock-analysis-info-list" data-count="'+filtered.length+'">'+filtered.join('')+'</dl></div>';
  }
  function infoItem(label, value, note, opts){
    opts = opts || {};
    var strVal = value == null ? '--' : String(value);
    var isMissing = strVal === '--' || strVal === '';
    var reasonText = opts.reason ? stockAnalysisFormatReason(opts.reason) : '';
    var tipParts = [];
    var baseHelp = stockAnalysisLabelHelp(label);
    if (baseHelp) tipParts.push(baseHelp);
    if (note) tipParts.push('口径：' + note);
    if (reasonText) tipParts.push((isMissing ? '缺数原因：' : '说明：') + reasonText);
    var helpText = tipParts.join('；');
    var labelHtml = helpText ? analysisHelp(label, helpText) : escapeHtml(label);
    var cls = opts.negative ? ' class="stock-analysis-negative"' : (isMissing ? ' class="stock-analysis-info-missing"' : '');
    var tags = (opts.tags || []).filter(Boolean).map(function(t){
      var tCls = t.kind ? ' stock-analysis-info-tag--' + t.kind : '';
      var tInner = t.help ? analysisHelp(t.text, t.help) : escapeHtml(t.text);
      return '<span class="stock-analysis-info-tag'+tCls+'">'+tInner+'</span>';
    }).join('');
    if (isMissing && reasonText) {
      tags += '<span class="stock-analysis-info-tag stock-analysis-info-tag--warn">'+analysisHelp('缺数', reasonText)+'</span>';
    }
    return '<div class="stock-analysis-info-item"><dt>'+labelHtml+'</dt><dd><strong'+cls+'>'+escapeHtml(strVal)+'</strong>'+(tags?'<span class="stock-analysis-info-tags">'+tags+'</span>':'')+'</dd></div>';
  }
  var isHk = (d.market === 'HK' || display.market === 'HK');
  var fs = display.field_status || {};
  var reasonOf = function (k) { return (fs[k] && fs[k].reason) ? fs[k].reason : ''; };
  var returnNote = isHk
    ? (v.return_start_mode === 'range'
      ? ('区间年化（自 ' + stockAnalysisDate(v.return_start_date) + ' 起）')
      : ('上市至今（起算日 ' + stockAnalysisDate(v.return_start_date) + '）'))
    : ('复权价格 · 起始 ' + stockAnalysisDate(v.return_start_date));
  var estSuffix = (isHk && v.dividend_is_estimated) ? ' · 按股本估算' : '';
  var estTag = (isHk && v.dividend_is_estimated) ? [{ text: '估算', kind: 'est', help: '港股按股本估算' }] : [];
  var returnTags = [];
  if (isHk && v.return_start_mode === 'range') returnTags.push({ text: '区间年化', kind: 'note', help: returnNote });
  var controllerTags = (controller.name && controller.type) ? [{ text: controller.type, kind: 'note' }] : [];
  // 反馈 #330：明确区分「尚未披露」「获取或解析失败」，不能把空字段直接当成没有实际控制人。
  // 反馈 F-05：空值按证据区分「从未采集 / 空响应 / 获取失败 / 明确尚未披露」，不能混成一个待核实。
  var controllerStatus = controller.status || '';
  var controllerMissingLabels = {
    not_disclosed: '尚未披露',
    never_collected: '尚未采集',
    empty_response: '暂无记录',
    failed: '获取失败',
  };
  var controllerMissingNotes = {
    not_disclosed: '公开资料明确尚未披露实际控制人，披露后会自动更新',
    never_collected: '该股实际控制人尚未采集，后续刷新会自动补齐',
    empty_response: '上游资料源未返回该股实际控制人信息，后续刷新会自动重试',
    failed: '实际控制人数据获取或解析失败，后续刷新会自动重试',
  };
  var controllerMissingLabel = controllerMissingLabels[controllerStatus] || '待核实';
  var controllerNote = controller.name
    ? [controller.type || '类型待核实', controller.source ? '来源：' + controller.source : '', (controller.updated_at || d.refreshed_at) ? '更新：' + stockAnalysisDate(controller.updated_at || d.refreshed_at) : ''].filter(Boolean).join(' · ')
    : (controllerMissingNotes[controllerStatus] || '暂无可靠实际控制人数据（待核实或上游未披露）');
  var reportText = (stockAnalysisDate(report.end_date) + ' ' + (report.type || '')).trim();
  var forecastTags = (forecast && forecast.end_date) ? [{ text: stockAnalysisDate(forecast.end_date), kind: 'note', help: forecastNote }] : [];
  var marketCapTags = [];
  if (isHk && v.circulating_market_cap == null) marketCapTags.push({ text: '无口径', kind: 'note', help: '港股暂无可靠等价字段' });
  if (valuation) valuation.innerHTML = [
    infoGroup('公司资料',[
      infoItem('所属行业', industryLabel, '行业体系与级别以数据源为准'),
      infoItem('上市日期', stockAnalysisDate(d.list_date), '年-月-日'),
      infoItem('实际控制人', controller.name || controllerMissingLabel, controllerNote, { tags: controllerTags })
    ].concat(isHk ? [
      infoItem('交易币种', display.currency_label || stockAnalysisCurrencyLabel(display.currency) || '--', '金额卡片与图表按交易币种展示'),
      infoItem('财报币种', display.report_currency_label || stockAnalysisCurrencyLabel(display.report_currency) || '--', '利润/净资产原币；跨币种比值按已落库汇率折算')
    ] : [])),
    infoGroup('估值水平',[
      infoItem('滚动市盈率', stockAnalysisNumber(v.pe_ttm,2), '最近12个月利润', { negative: v.pe_ttm<0, reason: reasonOf('pe_ttm') }),
      infoItem('静态市盈率', stockAnalysisNumber(v.pe_static,2), '最新完整年报', { negative: v.pe_static<0, reason: reasonOf('pe_static') }),
      infoItem('动态市盈率', stockAnalysisNumber(v.pe_forecast,2), isHk?'最新中报/季报年化':(v.pe_forecast_basis==='annualized_report'?'最新报告期年化':'业绩预告区间中值'), { negative: v.pe_forecast<0, reason: reasonOf('pe_forecast') }),
      infoItem('三年平均市盈率', stockAnalysisNumber(v.pe_three_year_avg,2), '最近三个年报平均利润', { negative: v.pe_three_year_avg<0, reason: reasonOf('pe_three_year_avg') }),
      infoItem('市净率', stockAnalysisNumber(v.pb,2), '最新归母净资产', { negative: v.pb<0, reason: reasonOf('pb') }),
      infoItem('扣除商誉市净率', stockAnalysisNumber(v.pb_ex_goodwill,2), '净资产扣除商誉', { negative: v.pb_ex_goodwill<0, reason: reasonOf('pb_ex_goodwill') })
    ]),
    infoGroup('分红与股息',[
      infoItem('股息率', stockAnalysisPercent(v.dividend_yield), '最近12个月税前现金分红', { reason: reasonOf('dividend_yield') }),
      infoItem('分红率', stockAnalysisPercent(v.payout_ratio), '最新年度'+estSuffix, { reason: reasonOf('payout_ratio'), tags: estTag }),
      infoItem('累计分红率', stockAnalysisPercent(v.cumulative_payout_ratio), '历史累计分红 '+stockAnalysisMoney(v.cumulative_dividend,display.currency)+' ÷ 历史累计盈利 '+stockAnalysisMoney(v.cumulative_profit,display.currency)+estSuffix, { reason: reasonOf('cumulative_payout_ratio'), tags: estTag }),
      infoItem('平均股息率', stockAnalysisPercent(v.average_dividend_yield), '累计分红率 × 最近12个月归母净利润 ÷ 当前市值'+estSuffix, { reason: reasonOf('average_dividend_yield'), tags: estTag })
    ]),
    infoGroup('盈利与回报',[
      infoItem('ROE', v.roe==null?'--':stockAnalysisNumber(v.roe,2)+'%', '最新完整年报'),
      infoItem('ROA', v.roa==null?'--':stockAnalysisNumber(v.roa,2)+'%', v.roa_source||'最新完整年报'),
      infoItem('上市至今年化收益率', stockAnalysisPercent(v.annualized_return_since_listing), returnNote, { negative: v.annualized_return_since_listing<0, reason: reasonOf('annualized_return_since_listing'), tags: returnTags })
    ]),
    infoGroup('市值结构',[
      infoItem(display.market_cap_label||'总市值', stockAnalysisMoney(v.market_cap,display.currency), isHk?'来源已验证的同一范围、同一币种估值，不用H股价格乘公司全体股本':'当前价格 × 总股本'),
      isHk ? '' : infoItem('A股市值', stockAnalysisMoney(v.a_share_market_cap), 'A股价格 × A股总股本'),
      infoItem(display.circulating_market_cap_label||'流通市值', stockAnalysisMoney(v.circulating_market_cap), isHk?'港股暂无可靠等价字段':'当前价格 × 流通股本', { tags: marketCapTags }),
      isHk ? '' : infoItem('自由流通市值', stockAnalysisMoney(v.free_float_market_cap), '当前价格 × 自由流通股本')
    ]),
    infoGroup('报告与预期',[
      infoItem('最新报告', reportText || '--', '公告日期 '+stockAnalysisDate(report.ann_date)),
      infoItem('业绩预期', forecastValue, forecastNote, { tags: forecastTags })
    ])
  ].join('');
  // 区块隔离：任一区块渲染异常只影响自身，不得中断其余区块（规范要求"一个区块缺资料不清空其他区块"）。
  // 此前用一串顺序调用，前面任一区块抛错会让后续全部空白，且异常冒泡到 loadStockAnalysis 的 catch 后
  // 只显示一条消息、控制台无记录，现象就是"只剩标题、内容全空"。
  function runSection(name, fn, containerId) {
    try { fn(); }
    catch (error) {
      if (window.console && console.error) console.error('[stock-analysis] 区块渲染失败：' + name, error);
      var el = document.getElementById(containerId);
      if (el && !el.textContent.trim()) el.innerHTML = '<div class="stock-analysis-chart-empty">该区块数据暂时无法展示</div>';
    }
  }
  runSection('盈利与分红稳定性', function(){ stockAnalysisRenderStability(d.stability||{}); }, 'stock-analysis-stability');
  runSection('股价及估值分位', function(){ stockAnalysisRenderPercentiles(d.percentiles||{}); }, 'stock-analysis-percentiles');
  runSection('盈利增长', function(){ stockAnalysisRenderGrowth(d.growth||{}, d); }, 'stock-analysis-growth');
  runSection('财务安全性', function(){ stockAnalysisRenderSafety(d.safety||{}); }, 'stock-analysis-safety');
  runSection('经营现金流与自由现金流', function(){ stockAnalysisRenderCashflow(d.cashflow||{}); }, 'stock-analysis-cashflow');
  runSection('公司公告', function(){ stockAnalysisRenderEvents(d.events||[]); }, 'stock-analysis-events');
  runSection('数据质量', function(){
    var quality=document.getElementById('stock-analysis-quality'), q=d.data_quality||{};
    if(quality) quality.textContent='利润表 '+(q.income_rows||0)+' 条 · 资产负债表 '+(q.balance_rows||0)+' 条 · 现金流量表 '+(q.cashflow_rows||0)+' 条 · 估值 '+(q.valuation_rows||0)+' 日。'+(q.research_notice||'');
  }, 'stock-analysis-quality');
}

function stockAnalysisRenderStability(s){var el=document.getElementById('stock-analysis-stability');if(!el)return;var reason=escapeHtml(s.reason||'');if(s.covered_years!=null)reason+='（已核验 ' + s.covered_years + '/10 个可比财年）';if(s.reason_url)reason+=' <a href="'+escapeHtml(s.reason_url)+'" target="_blank" rel="noopener noreferrer">查看公告</a>';function verdict(flag){if(s.status&&s.status!=='available')return '资料不足';return flag?'是':'否';}el.innerHTML='<table class="biz-table biz-table--compact stock-analysis-table"><thead><tr><th>项目</th><th>结论</th><th>异常年度</th><th>说明</th></tr></thead><tbody><tr><td>'+analysisHelp('最近十年持续盈利',stockAnalysisLabelHelp('最近十年持续盈利'))+'</td><td>'+verdict(s.profitable_each_year)+'</td><td>'+escapeHtml((s.no_profit_years||[]).join('、')||'无')+'</td><td>'+reason+'</td></tr><tr><td>'+analysisHelp('最近十年持续现金分红',stockAnalysisLabelHelp('最近十年持续现金分红'))+'</td><td>'+verdict(s.dividend_each_year)+'</td><td>'+escapeHtml((s.no_dividend_years||[]).join('、')||'无')+'</td><td>'+reason+'</td></tr></tbody></table>';if(window.BusinessTable)window.BusinessTable.attach(el,{page:'#main-stock-analysis',sticky:false})}
function stockAnalysisRenderPercentiles(p){var note=document.getElementById('stock-analysis-percentile-note');if(note)note.textContent=p.note||'';if(window.stockAnalysisRenderValuationChart)window.stockAnalysisRenderValuationChart(p)}
function stockAnalysisFormatReportPeriodLabel(rawDate) {
  var digits = String(rawDate || '').replace(/-/g, '').slice(0, 8);
  if (!/^\d{8}$/.test(digits)) return String(rawDate || '');
  var yr = digits.slice(0, 4), md = digits.slice(4);
  if (md === '1231') return yr + '年报';
  if (md === '0630') return yr + '中报';
  if (md === '0930') return yr + '三季报';
  if (md === '0331') return yr + '一季报';
  return yr + '-' + digits.slice(4, 6) + '-' + digits.slice(6, 8);
}
function stockAnalysisPriorPeriodDate(rawDate) {
  var digits = String(rawDate || '').replace(/-/g, '').slice(0, 8);
  if (!/^\d{8}$/.test(digits)) return '';
  return String(Number(digits.slice(0, 4)) - 1) + '-' + digits.slice(4, 6) + '-' + digits.slice(6, 8);
}
function stockAnalysisNormalizeGrowthMethod(entry, opts) {
  opts = opts || {};
  var rawMethod = String((entry && entry.method) || '').trim();
  var rawDetail = String((entry && entry.detail) || '').trim();
  var isHk = Boolean(opts.isHk);
  var years = opts.years || null;
  var subject = opts.subject || '净利润';
  var availYears = Array.isArray(opts.availYears) ? opts.availYears : [];
  var availCount = availYears.length;
  var availRange = availCount ? (availYears[availCount - 1] + '–' + availYears[0]) : '';
  var latestYear = availCount ? Number(availYears[0]) : null;
  var hkNoDedDetail = '港股采用香港/国际财务报告准则（HKFRS/IFRS），法定财报不要求单独列报 A 股口径的“扣除非经常性损益后的净利润”；现有数据接口也未提供扣非净利润字段，因此留空。';

  if (rawMethod === '港股财报未单独披露扣非净利润' || rawMethod === '港股财报未披露扣非（理杏仁亦无）' || rawMethod === '港股财报未单独披露，现有数据接口未提供该指标' || (isHk && opts.isDeducted && (!entry || entry.value == null))) {
    return { text: '港股财报未单独披露，现有数据接口未提供该指标', help: hkNoDedDetail };
  }
  if (rawMethod === 'CAGR' || rawMethod === '年化复合增速') {
    var startYr = latestYear != null && years ? (latestYear - years) : null;
    var rangeText = startYr != null ? (startYr + '年→' + latestYear + '年') : ('近' + (years || '') + '年');
    return {
      text: '年化复合增速',
      help: rawDetail || (rangeText + subject + '均为正数，按 ' + (years || '') + ' 年期年化复合增速计算：(期末 ÷ 期初)^(1/' + (years || '') + ') − 1。'),
    };
  }
  if (rawMethod === '带符号变化率，非CAGR' || rawMethod === '累计变动幅度（含亏损，非年化）') {
    var sYr = latestYear != null && years ? (latestYear - years) : null;
    var rText = sYr != null ? (sYr + '年→' + latestYear + '年') : ('近' + (years || '') + '年');
    return {
      text: '累计变动幅度（含亏损，非年化）',
      help: rawDetail || (rText + subject + '存在亏损或扭亏，负数无法开方计算年化复合增速，因此改用累计变动幅度：(期末 − 期初) ÷ |期初|；正数表示改善或转盈，负数表示恶化或转亏。'),
    };
  }
  if (rawMethod === '数据不足' || (!rawMethod && (!entry || entry.value == null))) {
    if (opts.isTenYearAvg) {
      var shortAvg = availCount ? ('缺少十年前年报（已入库' + availCount + '年）') : '缺少十年跨度年报数据';
      var detailAvg = '需要近期连续 3 个完整年度与十年前 3 个完整年度的归母净利润均值对比（至少需跨越 11 年以上年报）。'
        + (availRange ? ('当前已入库年报范围：' + availRange + '（共 ' + availCount + ' 年），缺少十年前对应年度数据。') : '当前已入库年报年限不足，无法计算。');
      return { text: shortAvg, help: rawDetail || detailAvg };
    }
    if (years) {
      var targetStart = latestYear != null ? (latestYear - years) : null;
      var shortPeriod = targetStart != null
        ? ('缺少' + targetStart + '年' + subject + '年报')
        : (availCount ? ('年报不足（已入库' + availCount + '年）') : ('缺少近' + years + '年' + subject + '年报'));
      var detailPeriod = '计算' + subject + '近' + years + '年增速需要完整起止年度年报'
        + (targetStart != null ? ('（' + targetStart + '年与' + latestYear + '年）') : '') + '。'
        + (availRange ? ('当前已入库年报范围：' + availRange + '（共 ' + availCount + ' 年），缺少对应起始年度数据。') : '当前缺少对应年度财报数据。');
      return { text: shortPeriod, help: rawDetail || detailPeriod };
    }
    return { text: '缺少对应年度财报数据', help: rawDetail || '缺少计算所需的历史财报数据。' };
  }
  return { text: rawMethod, help: rawDetail };
}
function stockAnalysisRenderGrowth(g, fullData){
  var el=document.getElementById('stock-analysis-growth');if(!el)return;
  var d = fullData || (window.stockAnalysisState && window.stockAnalysisState.data) || {};
  var isHk = String(d.market || '').toUpperCase() === 'HK' || /\.HK$/i.test(String(d.ts_code || ''));
  var availYears = ((d.stability && Array.isArray(d.stability.years)) ? d.stability.years : [])
    .map(function(row){ return Number(row && row.year); })
    .filter(function(y){ return Number.isInteger(y); })
    .sort(function(a,b){ return b - a; });
  var rows=[];
  var t=g.ten_year_average||{};
  var early=t.early_average,late=t.late_average;
  var hasAverages=early!=null&&late!=null&&Number.isFinite(Number(early))&&Number.isFinite(Number(late))&&Number(early)!==0;
  var averageGrowth=hasAverages?(late-early)/early:t.value;
  var avgInfo = hasAverages
    ? { text: '近期三年均值较十年前三年均值增幅', help: t.detail || '（近期三年均值－十年前三年均值）÷十年前三年均值。' }
    : stockAnalysisNormalizeGrowthMethod(t, { isHk: isHk, isTenYearAvg: true, availYears: availYears });
  rows.push(['十年三年均值增长', stockAnalysisPercent(averageGrowth), avgInfo.text, avgInfo.help]);
  [3,5,10].forEach(function(n){
    var p=(g.periods||{})[n]||{};
    var parentInfo = stockAnalysisNormalizeGrowthMethod(p.parent, { isHk: isHk, years: n, subject: '归母净利润', availYears: availYears });
    var dedInfo = stockAnalysisNormalizeGrowthMethod(p.deducted, { isHk: isHk, isDeducted: true, years: n, subject: '扣非净利润', availYears: availYears });
    rows.push(['归母净利润近'+n+'年', stockAnalysisPercent(p.parent&&p.parent.value), parentInfo.text, parentInfo.help]);
    rows.push(['扣非净利润近'+n+'年', stockAnalysisPercent(p.deducted&&p.deducted.value), dedInfo.text, dedInfo.help]);
  });
  var i=g.latest_interim_yoy;
  if(i){
    var curLabel = i.period_label || stockAnalysisFormatReportPeriodLabel(i.end_date);
    var priorDate = i.prior_end_date || stockAnalysisPriorPeriodDate(i.end_date);
    var priorLabel = i.prior_period_label || stockAnalysisFormatReportPeriodLabel(priorDate);
    var yoyShort = (curLabel && priorLabel) ? (curLabel + '较' + priorLabel + '同比') : (curLabel ? (curLabel + '同比') : '最新报告期同比');
    var parentMethod = i.parent_method || (i.parent != null ? yoyShort : ('缺少' + (curLabel || '最新报告期') + '归母对比数据'));
    var parentDetail = i.parent_detail || ('对比 ' + (i.end_date || '') + (curLabel ? '（' + curLabel + '）' : '') + ' 与上年同期 ' + priorDate + (priorLabel ? '（' + priorLabel + '）' : '') + ' 的归母净利润，公式：(本期 − 上年同期) ÷ |上年同期|。');
    var dedMethod, dedDetail;
    if (isHk && i.deducted == null) {
      var hkDed = stockAnalysisNormalizeGrowthMethod({ method: i.deducted_method, detail: i.deducted_detail, value: null }, { isHk: true, isDeducted: true });
      dedMethod = hkDed.text; dedDetail = hkDed.help;
    } else if (i.deducted != null) {
      dedMethod = i.deducted_method || yoyShort;
      dedDetail = i.deducted_detail || ('对比 ' + (i.end_date || '') + (curLabel ? '（' + curLabel + '）' : '') + ' 与上年同期 ' + priorDate + (priorLabel ? '（' + priorLabel + '）' : '') + ' 的扣非净利润，公式：(本期 − 上年同期) ÷ |上年同期|。');
    } else {
      dedMethod = i.deducted_method || ('缺少' + (curLabel || '最新报告期') + '扣非数据');
      dedDetail = i.deducted_detail || ('计算' + (curLabel || '最新报告期') + '扣非同比需要本期与上年同期扣非净利润，当前财报指标缺少对应期扣非数据。');
    }
    rows.push(['最新报告期归母同比', stockAnalysisPercent(i.parent), parentMethod, parentDetail]);
    rows.push(['最新报告期扣非同比', stockAnalysisPercent(i.deducted), dedMethod, dedDetail]);
  }
  el.innerHTML='<table class="biz-table biz-table--compact stock-analysis-table"><thead><tr><th>项目</th><th>结果</th><th>口径</th></tr></thead><tbody>'+rows.map(function(r){return '<tr><td>'+analysisHelp(r[0],stockAnalysisLabelHelp(r[0]))+'</td><td>'+escapeHtml(r[1])+'</td><td>'+analysisHelp(r[2],r[3])+'</td></tr>'}).join('')+'</tbody></table>';
  if(window.BusinessTable)window.BusinessTable.attach(el,{page:'#main-stock-analysis',sticky:false});
}
function stockAnalysisRenderSafety(s){var el=document.getElementById('stock-analysis-safety');if(el)el.innerHTML=stockAnalysisMetric('净现金安全额',stockAnalysisMoney(s.net_cash),s.report_end_date||'',false,s.net_cash_reason)+stockAnalysisMetric('利息保障倍数',stockAnalysisNumber(s.interest_coverage,2),'EBIT ÷ 利息费用',s.interest_coverage<0,s.interest_coverage_reason)+stockAnalysisMetric('市值 / 总负债',stockAnalysisNumber(s.market_cap_to_liability,2),s.industry_note||'',s.market_cap_to_liability<0)}
function stockAnalysisRenderCashflow(c){var el=document.getElementById('stock-analysis-cashflow');if(!el)return;var y=c.latest_year||{},a3=c.average_3y||{},a5=c.average_5y||{};el.innerHTML=stockAnalysisMetric('最近一年经营现金流',stockAnalysisMoney(y.operating,y.currency),y.end_date||'')+stockAnalysisMetric('最近一年自由现金流',stockAnalysisMoney(y.free,y.currency),'经营现金流－资本开支',false,y.free_reason)+stockAnalysisMetric('近三年平均经营现金流',stockAnalysisMoney(a3.operating,a3.currency),'')+stockAnalysisMetric('近三年平均自由现金流',stockAnalysisMoney(a3.free,a3.currency),'',false,a3.free_reason)+stockAnalysisMetric('近五年平均经营现金流',stockAnalysisMoney(a5.operating,a5.currency),'')+stockAnalysisMetric('近五年平均自由现金流',stockAnalysisMoney(a5.free,a5.currency),'',false,a5.free_reason)+(c.note?'<div class="u-c-muted stock-analysis-cashflow-note">'+escapeHtml(c.note)+'</div>':'')}
function stockAnalysisRenderEvents(events){var el=document.getElementById('stock-analysis-events');if(!el)return;if(!events.length){el.innerHTML='<div class="u-c-muted">尚未采集到公司公告，请点击“刷新数据”更新；不代表公司没有发布公告。</div>';return}el.innerHTML=events.map(function(e){var title=escapeHtml(e.title||'');var link=e.url?'<a href="'+escapeHtml(e.url)+'" target="_blank" rel="noopener noreferrer">'+title+'</a>':title;return '<div class="stock-analysis-event"><small>'+escapeHtml(e.event_date||'')+'</small><span class="stock-analysis-tag">'+escapeHtml(e.category||e.source||'')+'</span>'+link+'</div>'}).join('')}

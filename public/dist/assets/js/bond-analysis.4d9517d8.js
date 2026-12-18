// 证券分析（可转债侧）View（批次4：View／Presenter 分离）。
// 职责：只做联想/表单/渲染与交互绑定，并把用户操作上报给全局入口；取数与请求序号状态在 presenters/bond-analysis-presenter.js。
// 约定：本文件不直接发请求（静态门禁 frontend_api_client 校验），也不决定何时采集。
// View 对外入口（批次4）：Presenter 只调这些函数改界面，自己不碰 DOM。
function securityAnalysisLockListSelects() {
  var selects = ['security-analysis-select'].map(function(id){return document.getElementById(id);}).filter(Boolean);
  selects.forEach(function(s){s.disabled=true;s.innerHTML='<option value="">登录后可选择持仓和自选</option>';});

}
function securityAnalysisFillListSelects(payload) {
  var selects = ['security-analysis-select'].map(function(id){return document.getElementById(id);}).filter(Boolean);
  var options='<option value="">选择持仓或自选</option>'+(payload.data||[]).map(function(row){
    var tags=(row.held?'持仓':'')+(row.watchlisted?(row.held?' / 自选':'自选'):'');
    return '<option value="'+escapeHtml(row.code)+'">'+escapeHtml((row.name||row.code)+' · '+row.code+'（'+tags+'）')+'</option>';
  }).join('');
  selects.forEach(function(s){s.innerHTML=options; s.disabled=false;});
}
function securityAnalysisSetCodeInput(value, ctx) {
  var p = ctx === 'bond' ? 'bond-analysis-' : 'stock-analysis-';
  var input=document.getElementById(p+'code');
  if(input) input.value=value;
}
function securityAnalysisReadCodeValue(ctx) {
  var p = ctx === 'bond' ? 'bond-analysis-' : 'stock-analysis-';
  var input=document.getElementById(p+'code');
  return input&&input.value;
}
function securityAnalysisResetRefreshButtons() {
  ['stock-analysis-refresh','bond-analysis-refresh'].forEach(function(id){
    var button=document.getElementById(id); if(button){button.disabled=false;button.textContent='刷新数据';}
  });
}
function bondAnalysisSwitchView(view) {
  var articles = view === 'articles';
  var analysisPane = document.getElementById('bond-analysis-analysis-pane');
  var articlesPane = document.getElementById('bond-analysis-articles-pane');
  var analysisTab = document.getElementById('bond-analysis-view-analysis');
  var articlesTab = document.getElementById('bond-analysis-view-articles');
  if (analysisPane) { analysisPane.classList.remove('js-hidden'); analysisPane.style.display = articles ? 'none' : ''; }
  if (articlesPane) { articlesPane.classList.remove('js-hidden'); articlesPane.style.display = articles ? '' : 'none'; }
  if (analysisTab) { analysisTab.classList.toggle('selected', !articles); analysisTab.setAttribute('aria-selected', String(!articles)); }
  if (articlesTab) { articlesTab.classList.toggle('selected', articles); articlesTab.setAttribute('aria-selected', String(articles)); }
}
window.bondAnalysisSwitchView = bondAnalysisSwitchView;

function securityAnalysisHideBondContent() {
  var bond=document.getElementById('bond-analysis-content'); if(bond) bond.style.display='none';
}
function securityAnalysisHideStockContent() {
  var stock=document.getElementById('stock-analysis-content'); if(stock) stock.style.display='none';
}
function bondAnalysisSetRefreshButton(p, busy, text) {
  if (typeof document === 'undefined' || !document) return;
  var button=document.getElementById(p+'refresh');
  if(button){button.disabled=!!busy;button.textContent=text;}
}
function bondAnalysisRenderListFallbackView(row, payload, ctx) {
  stockAnalysisSetMessage('',false,ctx);
  var stock=document.getElementById('stock-analysis-content'), root=document.getElementById('bond-analysis-content');
  if(stock) stock.style.display='none'; if(root) root.style.display='block';
  var summary='详细分析尚未生成，以下展示上市列表中已有资料';
  bondAnalysisSet('bond-analysis-summary','<strong>'+escapeHtml(row.bond_name||row.ts_code)+'</strong><span>'+escapeHtml(row.ts_code||'')+'</span><span>现价：'+bondAnalysisNumber(row.price,3,' 元')+'</span><span>正股：'+escapeHtml(row.stock_name||'暂无数据')+'</span>');
  var updated=document.getElementById('bond-analysis-updated');
  if(updated) updated.textContent=summary+' · 行情日期：'+escapeHtml(payload.trade_date||'未知');
  bondAnalysisSet('bond-analysis-basic',bondAnalysisTable([
    ['正股价',bondAnalysisNumber(row.stock_price,3,' 元')],['转股价',bondAnalysisNumber(row.convert_price,3,' 元')],
    ['转股价值',bondAnalysisNumber(row.conversion_value,3,' 元')],['转股溢价率',bondAnalysisPercent(row.conversion_premium)],
    ['纯债价值',bondAnalysisNumber(row.bond_value,3,' 元')],['安全性',bondAnalysisText(row.safety)],
    ['到期时间',bondAnalysisDate(row.maturity_date)],['到期税前收益率',bondAnalysisPercent(row.maturity_yield_pre_tax)]
  ]));
  ['triggers','terms','price-history','no-revision','safety','credit','options','coupons'].forEach(function(id){
    var el=document.getElementById('bond-analysis-'+id);
    if(el) el.innerHTML='<div class="bond-analysis-empty">详细分析快照尚未生成</div>';
  });
}

function securityAnalysisHideSuggestions(ctx) {
  var p = ctx === 'bond' ? 'bond-analysis-' : 'stock-analysis-';
  var box=document.getElementById(p+'suggestions'), input=document.getElementById(p+'code');
  if(box) box.style.display='none';
  if(input){input.setAttribute('aria-expanded','false');input.removeAttribute('aria-activedescendant');}
  securityAnalysisState.suggestionIndex=-1;
}

function securityAnalysisClearListSelection(ctx) {
  var p = ctx === 'bond' ? 'bond-analysis-' : 'stock-analysis-';
  var select=document.getElementById(p+'select');
  if(select) select.value='';
}

function securityAnalysisRenderSuggestions(rows, ctx) {
  var p = ctx === 'bond' ? 'bond-analysis-' : 'stock-analysis-';
  var box=document.getElementById(p+'suggestions'), input=document.getElementById(p+'code');
  if(!box||!input) return;
  securityAnalysisState.suggestions=rows||[];
  securityAnalysisState.suggestionIndex=-1;
  if(!rows||!rows.length){
    box.innerHTML='<div class="security-analysis-suggestion-empty">没有找到可查询的股票或可转债</div>';
  } else {
    box.innerHTML=rows.map(function(row,index){
      var label=row.type==='bond'?'可转债':'股票';
      var detail=row.ts_code+(row.type==='bond'&&row.stock_name?' · 正股 '+row.stock_name:'');
      return '<button type="button" id="'+(p==='bond-analysis-'?'bond-analysis-option-':'security-analysis-option-')+index+'" class="security-analysis-suggestion" role="option" data-index="'+index+'" aria-selected="false">'+
        '<span class="security-analysis-suggestion-type '+(row.type==='bond'?'bond':'')+'">'+label+'</span>'+
        '<span class="security-analysis-suggestion-main"><strong>'+escapeHtml(row.name||row.code)+'</strong><small>'+escapeHtml(detail)+'</small></span></button>';
    }).join('');
    Array.prototype.forEach.call(box.querySelectorAll('.security-analysis-suggestion'),function(button){
      button.addEventListener('mousedown',function(event){event.preventDefault();});
      button.addEventListener('click',function(){securityAnalysisChooseSuggestion(Number(button.getAttribute('data-index')), ctx);});
    });
  }
  box.style.display='block'; input.setAttribute('aria-expanded','true');
}

function securityAnalysisMoveSuggestion(step, ctx) {
  var p = ctx === 'bond' ? 'bond-analysis-' : 'stock-analysis-';
  var rows=securityAnalysisState.suggestions||[];
  if(!rows.length) return;
  var next=securityAnalysisState.suggestionIndex+step;
  if(next<0) next=rows.length-1;
  if(next>=rows.length) next=0;
  securityAnalysisState.suggestionIndex=next;
  var box=document.getElementById(p+'suggestions'), input=document.getElementById(p+'code');
  Array.prototype.forEach.call(box.querySelectorAll('.security-analysis-suggestion'),function(button,index){
    var active=index===next; button.classList.toggle('active',active); button.setAttribute('aria-selected',active?'true':'false');
    if(active) button.scrollIntoView({block:'nearest'});
  });
  input.setAttribute('aria-activedescendant',(p==='bond-analysis-'?'bond-analysis-option-':'security-analysis-option-')+next);
}

function securityAnalysisChooseSuggestion(index, ctx) {
  var p = ctx === 'bond' ? 'bond-analysis-' : 'stock-analysis-';
  var row=(securityAnalysisState.suggestions||[])[index];
  if(!row) return;
  var input=document.getElementById(p+'code');
  if(input) input.value=row.ts_code||row.code;
  securityAnalysisClearListSelection(ctx);
  securityAnalysisHideSuggestions(ctx);
  securityAnalysisSubmit(null, ctx);
}

function securityAnalysisInitSearch(ctx) {
  var p = ctx === 'bond' ? 'bond-analysis-' : 'stock-analysis-';
  var input=document.getElementById(p+'code');
  if(!input||input.dataset.suggestReady) return;
  input.dataset.suggestReady='1';
  input.addEventListener('input',function(){
    securityAnalysisClearListSelection(ctx);
    clearTimeout(securityAnalysisState.searchTimer);
    securityAnalysisState.searchTimer=setTimeout(function(){securityAnalysisSearchSuggestions(input.value, ctx);},180);
  });
  input.addEventListener('focus',function(){if(String(input.value||'').trim()) securityAnalysisSearchSuggestions(input.value, ctx);});
  input.addEventListener('blur',function(){setTimeout(function(){securityAnalysisHideSuggestions(ctx);},120);});
  input.addEventListener('keydown',function(event){
    var visible=document.getElementById(p+'suggestions').style.display!=='none';
    if(event.key==='ArrowDown'&&visible){event.preventDefault();securityAnalysisMoveSuggestion(1,ctx);}
    else if(event.key==='ArrowUp'&&visible){event.preventDefault();securityAnalysisMoveSuggestion(-1,ctx);}
    else if(event.key==='Escape'){securityAnalysisHideSuggestions(ctx);}
    else if(event.key==='Enter'){
      event.preventDefault();
      if(visible&&securityAnalysisState.suggestions.length){
        if (securityAnalysisState.suggestionIndex >= 0 || securityAnalysisState.suggestions.length === 1) {
          securityAnalysisChooseSuggestion(securityAnalysisState.suggestionIndex >= 0 ? securityAnalysisState.suggestionIndex : 0, ctx);
        } else {
          stockAnalysisSetMessage('找到多个结果，请从联想列表中选择。', false, ctx);
        }
      } else securityAnalysisSubmit(null, ctx);
    }
  });
}

function securityAnalysisResetAccount() {
  securityAnalysisState.listSeq = (securityAnalysisState.listSeq || 0) + 1;
  securityAnalysisState.listLoaded = false;
  var select = document.getElementById('security-analysis-select');
  if (select) { select.disabled = true; select.innerHTML = '<option value="">登录后可选择持仓和自选</option>'; }
  if (typeof stockAnalysisResetAccount === 'function') stockAnalysisResetAccount();
}

function bondAnalysisText(value, suffix) {
  if (value === null || value === undefined || value === '') return '暂无数据';
  return escapeHtml(String(value)) + (suffix || '');
}
function bondAnalysisNumber(value, digits, suffix) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '暂无数据';
  // 分组位数跟随个人中心「金额显示设置」（线上反馈 #130），去尾零保持原显示位数
  return escapeHtml(fmtGroupedNumber(value, digits == null ? 2 : digits, { trimZeros: true })) + (suffix || '');
}
function bondAnalysisPercent(value) {
  return value === null || value === undefined || !Number.isFinite(Number(value)) ? '暂无数据' : bondAnalysisNumber(Number(value) * 100, 2, '%');
}
var bondAnalysisHelpTexts = {
  '转股价值':'正股价 ÷ 转股价 × 100。',
  '转股溢价率':'转债现价 ÷ 转股价值－1。',
  '基金持仓':'基金持有该转债的数量及占当前剩余规模的比例。',
  '剩余年限':'到期日距离当前日期的实际天数 ÷ 365.25。',
  '预估回售触发日':'未到回售期时从回售期起算；已到回售期时先检查本计息年度是否已回售，再从下一有效回售期计算满足条款所需的最早日期。当前价高于触发价时基于正股波动率估算。',
  '预估回售剩余年限':'预估回售触发日距离当前日期的实际天数 ÷ 365.25。',
  '预期回售到账日':'按当前正股价格和回售计数进度估算触发日，再加上预计到账时间。',
  '回售到账税前收益率':'（预计回售价 ÷ 转债现价）的最快回售剩余年限次方根－1；预计回售价含本金和应计利息。',
  '回售到账税后收益率':'仅对预计回售价中高于100元的利息部分扣除20%税，再按最快回售剩余年限计算年化收益率。',
  '转债/总市值':'可转债剩余规模 ÷ 正股总市值。',
  '强赎触发价':'当前转股价 × 强赎条款规定的价格比例。',
  '强赎天计数':'在强赎条款观察窗口内，正股收盘价达到强赎触发价的交易日数量。',
  '下修触发价':'当前转股价 × 下修条款规定的价格比例。',
  '下修天计数':'在下修条款观察窗口内，正股收盘价低于下修触发价的交易日数量；不下修锁定期内暂停计数。',
  '回售触发价':'当前转股价 × 回售条款规定的价格比例。',
  '回售天计数':'进入有效回售期后，在条款观察窗口内正股收盘价低于回售触发价的交易日数量。',
  '可转债安全性':'根据利息保障倍数、现金覆盖率和负债市值比等指标综合划分。',
  '利息保障倍数（符合：≥7）':'息税前利润（EBIT）÷ 利息费用。',
  '现金覆盖率（任一≥1）':'分别计算（货币资金＋交易性金融资产）÷流动负债、（货币资金＋交易性金融资产）÷有息负债；任一结果≥1即满足，页面展示两者中的较高值。',
  '负债/市值（符合：≤150%）':'正股总负债 ÷ 正股总市值。',
  '纯债价值':'优先使用数据源纯债价值；缺失时将剩余利息和到期兑付款按信用评级对应折现率折现。',
  '债底溢价率':'转债现价 ÷ 纯债价值－1。',
  '到期税前收益率（YTM）':'使未来税前利息和到期兑付款现值等于转债现价的年化内部收益率。',
  '到期税后收益率':'利息按20%税率扣税后，使未来现金流现值等于转债现价的年化内部收益率。',
  '税后利息':'票面利息 ×（1－20%）。',
  '期权价值（市价－纯债）':'转债现价－纯债价值。',
  'BS理论期权价值':'使用Black-Scholes模型，根据正股价、转股价、剩余期限、波动率、无风险利率和股息率计算。',
  '理论价值':'纯债价值＋Black-Scholes理论期权价值。',
  '理论偏离度':'转债现价 ÷ 理论价值－1。',
  '无风险利率':'Black-Scholes模型使用的年化无风险利率，默认读取服务端配置。',
  '正股年化波动率':'根据正股历史日收益率标准差 × √252计算。',
  '资产负债率':'总负债 ÷ 总资产。'
};
function bondAnalysisLabelHelp(label) { return bondAnalysisHelpTexts[label] || ''; }
function bondAnalysisSourceLink(url,label) {
  // 只放行已核验的官方 HTTPS 来源：上交所、深交所、巨潮；其余（含非 https）不生成链接（2026-10-21 审查 U-18）
  var match = /^https:\/\/([a-z0-9.-]+)\//i.exec(String(url || ''));
  var host = match ? match[1].toLowerCase() : '';
  var allowed = host === 'static.cninfo.com.cn' || host === 'www.cninfo.com.cn'
    || /(^|\.)sse\.com\.cn$/.test(host) || /(^|\.)szse\.cn$/.test(host);
  return allowed ? '<a href="'+escapeHtml(url)+'" target="_blank" rel="noopener">'+escapeHtml(label||'查看公告')+'</a>' : '';
}
function bondAnalysisRevisionType(row) {
  var reason=String(row&&row.reason||'');
  var before=(row&&row.price_before!=null&&row.price_before!=='')?Number(row.price_before):NaN;
  var after=(row&&row.price_after!=null&&row.price_after!=='')?Number(row.price_after):NaN;
  var floor=(row&&row.revision_floor_price!=null&&row.revision_floor_price!=='')?Number(row.revision_floor_price):NaN;
  if(/送股|转增|派发新股|增发|配股|非公开发行股票|授予.{0,12}股票/.test(reason)) return '派发新股';
  if(/分红|利润分配|权益分派|派息/.test(reason)) return '分红';
  if(/回购注销/.test(reason)) return '回购注销';
  if(/向下修正|下修/.test(reason)||Number.isFinite(before)&&Number.isFinite(after)&&after<before){
    var floorTick=Math.ceil((floor-0.00000001)*100)/100;
    if(Number.isFinite(after)&&Number.isFinite(floor)&&floor>0) return '<span class="bond-analysis-revision-down">'+(Math.abs(after-floorTick)<=0.005?'下修到底':'下修不到底')+'</span>';
    if(row&&row.reached_floor===true) return '<span class="bond-analysis-revision-down">下修到底</span>';
    if(row&&row.reached_floor===false) return '<span class="bond-analysis-revision-down">下修不到底</span>';
    return '<span class="bond-analysis-revision-down">下修</span>';
  }
  return '其他';
}
function bondAnalysisDateInline(value) {
  if (!value) return '';
  var text = String(value);
  if (/T.*Z$/.test(text)) {
    var date = new Date(text);
    if (!Number.isNaN(date.getTime())) return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
  }
  return text.slice(0, 10);
}
function bondAnalysisRevisionNote(row) {
  var reason=String(row&&row.reason||'');
  if(/送股|转增|派发新股|增发|配股|非公开发行股票|授予.{0,12}股票/.test(reason)) return '派发新股';
  if(/分红|利润分配|权益分派|派息/.test(reason)) return '分红';
  if(/回购注销/.test(reason)) return '回购注销股票导致转股价上调';
  var before=Number(row&&row.price_before), after=Number(row&&row.price_after), floor=Number(row&&row.revision_floor_price);
  var isDown=/向下修正|下修/.test(reason)||(Number.isFinite(before)&&Number.isFinite(after)&&after<before);
  if(isDown){
    var parts=[];
    if(Number.isFinite(after)&&Number.isFinite(floor)&&floor>0){
      var floorTick=Math.ceil((floor-0.00000001)*100)/100;
      var reached=Math.abs(after-floorTick)<=0.005;
      parts.push(reached?('下修到底（下修底价 '+floorTick.toFixed(2)+' 元）'):('未下修到底，下修底价 '+floorTick.toFixed(2)+' 元'));
    } else {
      parts.push('转股价下修（详情见公告链接）');
    }
    var proposal=bondAnalysisDateInline(row&&row.proposal_date);
    var meeting=bondAnalysisDateInline(row&&row.meeting_date);
    var effective=bondAnalysisDateInline(row&&row.change_date);
    var timeline=[];
    if(proposal) timeline.push('提议 '+proposal);
    if(meeting) timeline.push('开会确定 '+meeting);
    if(effective) timeline.push('生效 '+effective);
    if(proposal||meeting) parts.push(timeline.join(' · '));
    return escapeHtml(parts.join('；'));
  }
  return Number(row&&row.price_after)<Number(row&&row.price_before)?'转股价下修':'转股价调整';
}
function bondAnalysisDate(value) {
  if (!value) return '暂无数据';
  var text=String(value);
  if (/T.*Z$/.test(text)) {
    var date=new Date(text);
    if(!Number.isNaN(date.getTime())) return escapeHtml(new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(date));
  }
  return escapeHtml(text.slice(0,10));
}
function bondAnalysisTable(rows) {
  var cells = rows.map(function(row) { return '<th>' + analysisHelp(row[0],bondAnalysisLabelHelp(row[0])) + '</th><td>' + (row[1] || '暂无数据') + '</td>'; });
  var body = '';
  for (var i = 0; i < cells.length; i += 2) body += '<tr>' + cells[i] + (cells[i + 1] || '<th></th><td></td>') + '</tr>';
  return '<div class="biz-table-scroll bond-analysis-table-wrap"><table class="biz-table biz-table--detail bond-analysis-table"><tbody>' + body + '</tbody></table></div>';
}
function bondAnalysisListTable(headers, rows) {
  if (!rows || !rows.length) return '<div class="bond-analysis-empty">暂无数据</div>';
  return '<div class="biz-table-scroll bond-analysis-table-wrap"><table class="biz-table bond-analysis-list-table"><thead><tr>' + headers.map(function(h){return '<th>'+analysisHelp(h,bondAnalysisLabelHelp(h))+'</th>';}).join('') +
    '</tr></thead><tbody>' + rows.map(function(row){return '<tr>'+row.map(function(value){return '<td>'+(value || '暂无数据')+'</td>';}).join('')+'</tr>';}).join('') + '</tbody></table></div>';
}
function bondAnalysisSet(id, html) { var el=document.getElementById(id); if(el) { el.innerHTML=html; if(window.BusinessTable) window.BusinessTable.attach(el,{page:'#main-stock-analysis',top:'.nav',sticky:!el.querySelector('.biz-table--detail')}); } }
function securityAnalysisKind(code) {
  var text = String(code || '').toUpperCase();
  if (/\.HK$/.test(text)) return 'stock';
  var digits = text.replace(/\D/g, '');
  return /^(110|111|113|118|123|127|128)\d{3}$/.test(digits) ? 'bond' : 'stock';
}

securityAnalysisInitSearch();

function bondAnalysisResetNetAssetText(basic) {
  if (basic.reset_net_asset_floor_applicable === true) return '不允许下修低于每股净资产';
  if (basic.reset_net_asset_floor_applicable === false) return '允许下修低于每股净资产（条款未设净资产底线）';
  return '是否允许下修低于每股净资产：待核实';
}

function bondAnalysisRender(d, ctx) {
  stockAnalysisSetMessage('', false, ctx);
  var stock=document.getElementById('stock-analysis-content'), root=document.getElementById('bond-analysis-content');
  if(stock) stock.style.display='none'; if(root) root.style.display='block';
  var suEl=document.getElementById('stock-analysis-updated'); if(suEl) suEl.style.display='none';
  var buEl=document.getElementById('bond-analysis-updated'); if(buEl){buEl.classList.remove('js-hidden');buEl.style.display='';}
  var q=d.quote||{}, b=d.basic||{}, terms=d.terms||{}, safety=d.safety||{}, bond=d.bond||{}, option=d.option||{}, stockData=d.stock||{}, credit=d.credit||{};
  var resetNetAssetText=bondAnalysisResetNetAssetText(b);
  var marketQuote=d.market_quote;
  var price=marketQuote ? marketQuote.price : q.bond_price;
  var change=marketQuote ? marketQuote.change : q.bond_change_pct;
  var changeClass=Number(change)>0?'bond-analysis-up':Number(change)<0?'bond-analysis-down':'';
  var delistedTag=d.is_delisted?'<span class="bond-analysis-delisted">已退市</span>':'';
  var stockLink = d.stock_code
    ? '<button type="button" class="hub-inline-link" data-act="openSecurityAnalysis" data-arg1="' + escapeHtml(d.stock_code) + '" title="查看正股深度分析与财报三表">正股：' + escapeHtml(d.stock_name || d.stock_code) + ' →</button>'
    : '<span>正股：' + escapeHtml(d.stock_name || d.stock_code || '暂无数据') + '</span>';
  bondAnalysisSet('bond-analysis-summary','<strong>'+escapeHtml(d.name||d.ts_code||'可转债')+'</strong>'+delistedTag+'<span>'+escapeHtml(d.ts_code||'')+'</span><span>现价：'+bondAnalysisNumber(price,3,' 元')+'</span><span class="'+changeClass+'">涨跌：'+(change==null?'暂无数据':bondAnalysisNumber(change,2,'%'))+'</span>'+stockLink);
  var updated=document.getElementById((ctx==='bond'?'bond-analysis-':'stock-analysis-')+'updated'); if(updated){
    var utxt='分析基准：'+(d.as_of||'--')+' · '+(marketQuote ? '行情：'+new Date(marketQuote.quote_time).toLocaleString('sv-SE',{timeZone:'Asia/Shanghai'}) : q.source==='tencent'?'实时行情':'收盘数据');
    if(d.completeness&&d.completeness.status==='partial'){
      var undisclosed=d.completeness.not_disclosed_fields||[];
      var pending=d.completeness.missing.filter(function(field){return undisclosed.indexOf(field)<0;});
      if(pending.length)utxt+=' · 尚有 '+pending.length+' 项资料待补全';
      if(undisclosed.length)utxt+=' · 持有人名单未披露';
    }
    if(d.needs_refresh && d.freshness && d.freshness.reasons && d.freshness.reasons.length){
      utxt+=' · 数据待更新：'+d.freshness.reasons.map(function(r){return r.message;}).join('；');
    }
    updated.textContent=utxt;
  }
  // 注入动态波动率提示到预估回售触发日的浮框中
  var putHelp='未到回售期时从回售期起算；已到回售期时先检查本计息年度是否已回售，再从下一有效回售期计算满足条款所需的最早日期。';
  if (b.expected_put_assumption) putHelp = b.expected_put_assumption + '。' + putHelp;
  bondAnalysisHelpTexts['预估回售触发日'] = putHelp;
  bondAnalysisSet('bond-analysis-basic',bondAnalysisTable([
    ['正股价',bondAnalysisNumber(q.stock_price,3,' 元')],['正股PB',bondAnalysisNumber(stockData.pb,2,' 倍')],
    ['转股价',bondAnalysisNumber(b.convert_price,3,' 元')],['转股价值',bondAnalysisNumber(b.convert_value,3,' 元')],
    ['转股溢价率',bondAnalysisPercent(b.convert_premium)],['到期时间',bondAnalysisDate(b.maturity_date)],
    ['基金持仓',b.fund_holding?bondAnalysisNumber(b.fund_holding.fund_count,0,'只 / ')+bondAnalysisNumber(b.fund_holding.holding_quantity,2,'万张')+'（报告期 '+bondAnalysisDate(b.fund_holding.report_date)+'）<br><small>占剩余规模：'+bondAnalysisPercent(b.fund_holding.holding_ratio)+'</small>':(d.data_status&&d.data_status.fund_holding==='not_disclosed'?'报告未披露（'+bondAnalysisDate(d.data_status.fund_holding_report_date)+'）':d.data_status&&d.data_status.fund_holding==='not_due'?'尚未到发行后定期报告披露期':'暂无数据')],['剩余年限',bondAnalysisNumber(b.remaining_years,2,' 年')],
    ['剩余规模',bondAnalysisNumber(b.remain_size,2,' 亿元')],    ['预估回售触发日',bondAnalysisDate(b.estimated_put_trigger_date)],
    ['预估回售剩余年限',bondAnalysisNumber(b.estimated_put_remaining_years,2,' 年')],['预期回售到账日',b.expected_put_payment_date?bondAnalysisDate(b.expected_put_payment_date):(b.expected_put_status==='opportunity_used'?'本计息年度回售机会已使用':(b.expected_put_status==='current_price_not_below_trigger'?'当前价未低于回售触发价，暂不估算':'暂无数据'))],
    ['回售到账税前收益率',bondAnalysisPercent(b.put_yield_pre_tax)],['回售到账税后收益率',bondAnalysisPercent(b.put_yield_after_tax)],
    ['转债/总市值',bondAnalysisPercent(b.bond_to_market_cap)],['转股起始日',bondAnalysisDate(b.conv_start_date)],
    ['转股截止日',bondAnalysisDate(b.conv_end_date)],['1PB参考价',(stockData.pb>0&&q.stock_price!=null?bondAnalysisNumber(Number(q.stock_price)/Number(stockData.pb),3,' 元'):'暂无数据')+'<br><small>'+resetNetAssetText+'</small>']
  ]));
  bondAnalysisSet('bond-analysis-triggers',bondAnalysisTable([
    ['强赎触发价',bondAnalysisNumber(b.call_trigger_price,3,' 元')],['强赎天计数',b.call_day_count==null?'暂无数据':bondAnalysisNumber(b.call_day_count,0,' / '+b.call_required_days+' 天')+(b.call_met?'（已满足）':'')],
    ['下修触发价',bondAnalysisNumber(b.reset_trigger_price,3,' 元')],['下修天计数',b.reset_status==='floor_blocked'?'净资产底线限制':b.reset_active===false?'不下修锁定期（至 '+bondAnalysisDate(b.reset_valid_until)+'；'+bondAnalysisDate(b.reset_restart_date)+' 重新起算）':(b.reset_day_count==null?'暂无数据':bondAnalysisNumber(b.reset_day_count,0,' / '+b.reset_required_days+' 天')+(b.reset_met?'（已满足）':'（累计）'))],
    ['回售触发价',bondAnalysisNumber(b.put_trigger_price,3,' 元')],['回售天计数',b.put_opportunity_used?'本计息年度回售机会已使用':(b.put_active?(b.put_day_count==null?'暂无数据':bondAnalysisNumber(b.put_day_count,0,' / '+b.put_required_days+' 天')+'（已观察 '+bondAnalysisNumber(b.put_observed_days,0,' 个交易日')+'）'+(b.put_met?'（已满足）':'')):'尚未进入回售期')]
  ]));
  bondAnalysisSet('bond-analysis-terms',bondAnalysisTable([
    ['募资用途','<div class="bond-analysis-purpose">'+bondAnalysisText(b.fundraising_purpose)+'</div>'+(b.fundraising_source_url?'<small>'+bondAnalysisSourceLink(b.fundraising_source_url,'查看募集说明书')+'</small>':'')],['下修条款',bondAnalysisText(terms.reset&&terms.reset.text)+'<br><small>'+resetNetAssetText+'</small>'+(terms.reset&&terms.reset.note?'<br><small>注：'+bondAnalysisText(terms.reset.note)+'</small>':'')],
    ['强赎条款',bondAnalysisText(terms.call&&terms.call.text)],['回售条款',bondAnalysisText(terms.put&&terms.put.text)],
    ['到期赎回价',bondAnalysisText(terms.maturity_call_price)],['回售价',bondAnalysisNumber(b.put_redemption_price,3,' 元')]
  ]));
  var history=d.history||{};
  bondAnalysisSet('bond-analysis-price-history',bondAnalysisListTable(['决议/公告日','生效日期','原转股价','新转股价','类型','状态','说明','公告'],(history.price_changes||[]).map(function(r){return [bondAnalysisDate(r.publish_date),bondAnalysisDate(r.change_date),bondAnalysisNumber(r.price_before,3,' 元'),bondAnalysisNumber(r.price_after,3,' 元'),bondAnalysisRevisionType(r),'成功',bondAnalysisRevisionNote(r),bondAnalysisSourceLink(r.source_url,'查看')];})));
  bondAnalysisSet('bond-analysis-no-revision',bondAnalysisListTable(['决议日','重新起算日','说明','公告'],(history.no_revision||[]).map(function(r){return [bondAnalysisDate(r.announced_at),r.next_eligible_date?bondAnalysisDate(r.next_eligible_date):'次一交易日',bondAnalysisText(r.summary||'本次不下修'),bondAnalysisSourceLink(r.source_url,'查看')];})));
  bondAnalysisSet('bond-analysis-safety',bondAnalysisTable([
    ['可转债安全性',bondAnalysisText(safety.rating)],['利息保障倍数（符合：≥7）',bondAnalysisNumber(safety.interest_coverage,2,' 倍')],
    ['现金覆盖率（任一≥1）',bondAnalysisNumber(safety.cash_coverage,2,' 倍')],['负债/市值（符合：≤150%）',bondAnalysisPercent(safety.liability_to_market_cap)],
    ['可转债评级',bondAnalysisText(credit.newest_rating||credit.issue_rating)],['评级机构',bondAnalysisText(credit.rating_company)]
  ]));
  bondAnalysisSet('bond-analysis-bond',bondAnalysisTable([
    ['纯债价值',bondAnalysisNumber(bond.pure_bond_value,3,' 元')+(bond.pure_bond_method?'<br><small>'+bondAnalysisText(bond.pure_bond_method)+'</small>':'')],['债底溢价率',bondAnalysisPercent(bond.bond_floor_premium)],
    ['债券利息',bond.coupons&&bond.coupons.length?'详见下方逐年利息明细'+(bond.coupon_source_url?' · '+bondAnalysisSourceLink(bond.coupon_source_url,'查看募集说明书'):''):(bond.coupon_rate==null?bondAnalysisText(bond.rate_clause):bondAnalysisNumber(bond.coupon_rate,3,'%'))],['到期税前收益率（YTM）',bondAnalysisPercent(bond.maturity_yield_pre_tax)],
    ['到期税后收益率',bondAnalysisPercent(bond.maturity_yield_after_tax)],['担保',bond.guarantor||bond.guarantee_type?bondAnalysisText((bond.guarantor||'有')+(bond.guarantee_type?' / '+bond.guarantee_type:'')):'无']
  ]));
  bondAnalysisSet('bond-analysis-coupons',bondAnalysisListTable(['计息年度','票面利率','付息日','税前利息','税后利息'],(bond.coupons||[]).map(function(r){return [r.is_current?'<span class="bond-analysis-current-coupon">第'+bondAnalysisNumber(r.interest_year,0)+'年（当前）</span>':'第'+bondAnalysisNumber(r.interest_year,0)+'年',bondAnalysisNumber(r.coupon_rate,3,'%'),bondAnalysisDate(r.pay_date),bondAnalysisNumber(r.pre_tax_interest,3,' 元'),bondAnalysisNumber(r.after_tax_interest,3,' 元')];})));
  bondAnalysisSet('bond-analysis-option',bondAnalysisTable([
    ['期权价值（市价－纯债）',bondAnalysisNumber(option.option_value,3,' 元')],['BS理论期权价值',bondAnalysisNumber(option.theoretical_option_value,3,' 元')],
    ['理论价值',bondAnalysisNumber(option.theoretical_value,3,' 元')],['理论偏离度',bondAnalysisPercent(option.theoretical_deviation)],
    ['无风险利率',bondAnalysisPercent(option.risk_free_rate)],['估值模型',bondAnalysisText(option.model)]
  ]));
  bondAnalysisSet('bond-analysis-option-method',bondAnalysisText(option.method_note)+(option.volatility==null?'':'；年化波动率 '+bondAnalysisPercent(option.volatility)));
  bondAnalysisSet('bond-analysis-stock',bondAnalysisTable([
    ['正股PE',bondAnalysisNumber(stockData.pe,2,' 倍')+(stockData.pe_source?'（'+bondAnalysisText(stockData.pe_source)+'）':'')],['正股PB',bondAnalysisNumber(stockData.pb,2,' 倍')],
    ['正股年化波动率',bondAnalysisPercent(stockData.annualized_volatility)],['资产负债率',bondAnalysisPercent(stockData.asset_liability_ratio)],
    ['正股总市值',stockAnalysisMoney(stockData.total_market_cap)],['股息率',bondAnalysisPercent(stockData.dividend_yield)]
  ]));
  bondAnalysisSet('bond-analysis-ratings',bondAnalysisListTable(['评级日','公告日','评级','展望','评级机构'],(d.rating_history||[]).map(function(r){return [bondAnalysisDate(r.rating_date),bondAnalysisDate(r.announced_at),bondAnalysisText(r.rating),bondAnalysisText(r.rating_outlook)+(r.outlook_estimated?'（沿用值，待核验）':''),bondAnalysisText(r.rating_company)];})));
  var status=d.data_status||{}, labels={requires_5000_points:'需5000积分权限',requires_5000_points_or_report_parse:'需5000积分权限或报告解析',parsed_from_clause:'已从利率条款解析',announcement_parsed:'历史公告解析',no_matching_announcement:'未找到匹配公告',calculated:'已计算',not_yet_calculable:'当前尚不能计算',put_period_not_found:'未识别回售期',calculation_inputs_incomplete:'计算参数不完整',permission_or_unavailable:'权限不足或数据不可用',unavailable:'暂无数据',ok:'已更新'};
  bondAnalysisSet('bond-analysis-status','数据状态：'+Object.keys(status).map(function(key){return escapeHtml(key)+'：'+escapeHtml(labels[status[key]]||status[key]);}).join('；'));
}

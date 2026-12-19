(function () {
  function renderStabilityChart(s, selectedRange) {
    var el=document.getElementById('stock-analysis-stability');if(!el)return;
    var allRows=(s.years||[]).slice().reverse(),historyMap={};(s.dividend_history||[]).forEach(function(r){var key=[r.end_date,r.cash_div,r.stk_bo_rate,r.stk_co_rate].join('|'),stage=/实施/.test(r.div_proc||'')?3:/股东大会通过/.test(r.div_proc||'')?2:/预案/.test(r.div_proc||'')?1:0,current=historyMap[key],currentStage=current?(/实施/.test(current.div_proc||'')?3:/股东大会通过/.test(current.div_proc||'')?2:/预案/.test(current.div_proc||'')?1:0):-1;if(!current||stage>currentStage||(stage===currentStage&&String(r.ann_date||'')>String(current.ann_date||'')))historyMap[key]=r;});var allHistory=Object.keys(historyMap).map(function(key){return historyMap[key]});
    function normalizeDate(v){return String(v||'').replace(/-/g,'').slice(0,8);}
    function displayDate(v){v=normalizeDate(v);return /^\d{8}$/.test(v)?v.slice(0,4)+'-'+v.slice(4,6)+'-'+v.slice(6,8):(v||'--');}
    function inputDate(v){return displayDate(v)==='--'?'':displayDate(v);}
    // 港股/美股图表按交易币种展示（后端已把利润与分红折算到同一币种），不再硬编码「亿元/元」。
    var display=(window.stockAnalysisState&&stockAnalysisState.data&&stockAnalysisState.data.display)||{};
    var chartCurrency=String(display.currency||'CNY').toUpperCase();
    var chartCurrencyName=(window.stockAnalysisCurrencyName?stockAnalysisCurrencyName(chartCurrency):'')||'元';
    // 严格区分「缺失」与「真实零」：null/undefined/''/NaN 视为缺失，绝不折算成 0（F-04）。
    function amountValue(v){if(v===null||v===undefined||v==='')return null;var n=Number(v);return Number.isFinite(n)?n:null;}
    function amountLabel(v){var n=amountValue(v);return n===null?'--':stockAnalysisMoney(n,chartCurrency);}
    var endDefault=CoreDate.todayInZone('Asia/Shanghai'),startDefault=CoreDate.subtractYears(endDefault,10);
    var range=selectedRange||{start:startDefault,end:endDefault,activeYears:10},startKey=normalizeDate(range.start),endKey=normalizeDate(range.end);
    var rows=allRows.filter(function(r){var d=r.year+'1231';return d>=startKey&&d<=endKey;});
    var history=allHistory.filter(function(r){var d=normalizeDate(r.ann_date||r.ex_date||r.end_date);return d>=startKey&&d<=endKey;});

    function controls(){return DateRangeControl.render({id:'stock-analysis-dividend-range',label:'查看分红时间',start:inputDate(range.start),end:inputDate(range.end),activeYears:range.activeYears,presets:[50,30,20,10,5,3]});}
    // #210：累计分红与归母净利润合计优先对齐同一财年集合（rows），避免港股空 dividend_history 或跨年公告日错位导致显示「--」；
    // 仅当 rows 中无任何有效分红值时回退 history 汇总，严格区分缺失（null）与真实零（0）。
    var rowDividendValues=rows.map(function(r){return amountValue(r.dividend);}).filter(function(v){return v!==null;});
    var historyDividendValues=history.map(function(r){return amountValue(r.amount);}).filter(function(v){return v!==null;});
    var dividendValues=rowDividendValues.length?rowDividendValues:historyDividendValues;
    var profitValues=rows.map(function(r){return amountValue(r.profit);}).filter(function(v){return v!==null;});
    var totalDividend=dividendValues.length?dividendValues.reduce(function(sum,v){return sum+v;},0):null;
    var totalProfit=profitValues.length?profitValues.reduce(function(sum,v){return sum+v;},0):null;
    var cumulativeRatio=(totalProfit===null||totalProfit===0||totalDividend===null)?null:totalDividend/totalProfit;
    function summary(){return '<div class="stock-analysis-period-summary"><div><span>筛选区间</span><strong>'+escapeHtml(displayDate(startKey))+' 至 '+escapeHtml(displayDate(endKey))+'</strong></div><div><span>累计分红金额（'+escapeHtml(chartCurrency)+'）</span><strong>'+escapeHtml(amountLabel(totalDividend))+'</strong></div><div><span>归母净利润合计（'+escapeHtml(chartCurrency)+'）</span><strong>'+escapeHtml(amountLabel(totalProfit))+'</strong></div><div><span>累计分红率</span><strong>'+escapeHtml(stockAnalysisPercent(cumulativeRatio))+'</strong></div></div>';}
    function historyTable(){
      var historyCode=String((window.stockAnalysisState&&stockAnalysisState.data&&stockAnalysisState.data.ts_code)||'');
      var historyIsHk=/\.HK$/i.test(historyCode);
      var hkFieldTitle=historyIsHk?' title="港股分红接口未提供送股、转增与股权登记日"':'';
      var historyByYear={};history.forEach(function(r){(historyByYear[r.year]||(historyByYear[r.year]=[])).push(r);});
      var tableRows=[];rows.slice().reverse().forEach(function(yearRow){
        var records=historyByYear[yearRow.year]||[];
        if(records.length){tableRows=tableRows.concat(records);return;}
        var details=(yearRow.dividend_details||[]).filter(function(d){return (amountValue(d.amount)||0)>0||(amountValue(d.cash_div)!=null?amountValue(d.cash_div):amountValue(d.cash_per_share))>0;});
        if(details.length){
          details.forEach(function(d){
            var amt=amountValue(d.amount);
            var yrProfit=amountValue(yearRow.profit);
            tableRows.push({
              year:yearRow.year,
              end_date:d.end_date||yearRow.year+'1231',
              ann_date:d.ann_date||yearRow.report_ann_date||'',
              record_date:d.record_date||'',
              ex_date:d.ex_date||'',
              div_proc:d.div_proc||'实施',
              stk_bo_rate:d.stk_bo_rate!=null?d.stk_bo_rate:null,
              stk_co_rate:d.stk_co_rate!=null?d.stk_co_rate:null,
              cash_div:d.cash_div!=null?d.cash_div:d.cash_per_share,
              amount:amt,
              profit:yrProfit,
              payout_ratio:(amt!==null&&yrProfit!==null&&yrProfit>0)?amt/yrProfit:null,
              annual_payout_ratio:yearRow.annual_payout_ratio!=null?yearRow.annual_payout_ratio:yearRow.payout_ratio,
              no_dividend:false
            });
          });
          return;
        }
        var knownDividend=amountValue(yearRow.dividend);
        if(knownDividend!==null&&knownDividend>0){
          tableRows.push({year:yearRow.year,end_date:yearRow.year+'1231',ann_date:yearRow.report_ann_date,div_proc:'已分红',stk_bo_rate:null,stk_co_rate:null,cash_div:null,amount:knownDividend,profit:yearRow.profit,payout_ratio:yearRow.payout_ratio,annual_payout_ratio:yearRow.annual_payout_ratio!=null?yearRow.annual_payout_ratio:yearRow.payout_ratio,no_dividend:false});
          return;
        }
        tableRows.push({year:yearRow.year,end_date:yearRow.year+'1231',ann_date:yearRow.report_ann_date,div_proc:knownDividend===null?'暂无分红记录':'未分红',stk_bo_rate:knownDividend===null?null:0,stk_co_rate:knownDividend===null?null:0,cash_div:knownDividend===null?null:0,amount:knownDividend===null?null:0,profit:yearRow.profit,payout_ratio:knownDividend===null?null:0,annual_payout_ratio:knownDividend===null?null:0,no_dividend:true});
      });
      if(!tableRows.length)return '<h4 class="stock-analysis-history-title">历史分红记录</h4><div class="stock-analysis-chart-empty">所选时间内暂无年度记录</div>';
      var counts={};tableRows.forEach(function(r){counts[r.year]=(counts[r.year]||0)+1;});var shown={};
      function perTen(v){var n=amountValue(v);return n===null?'--':stockAnalysisNumber(n*10,3);}
      function reportPeriod(v){if(!v)return '--';var m=String(v).slice(4,8),q=m==='0331'?'Q1':m==='0630'?'Q2':m==='0930'?'Q3':m==='1231'?'Q4':'';return String(v).slice(0,4)+(q?'-'+q:'');}
      var body=tableRows.map(function(r){var annual='';if(!shown[r.year]){shown[r.year]=true;annual='<td rowspan="'+counts[r.year]+'" class="stock-analysis-history-annual">'+escapeHtml(stockAnalysisPercent(r.annual_payout_ratio))+'</td>';}
        return '<tr class="'+(r.no_dividend?'stock-analysis-no-dividend':'')+'"><td>'+escapeHtml(displayDate(r.ann_date))+'</td><td>'+escapeHtml(perTen(r.stk_bo_rate))+'</td><td>'+escapeHtml(perTen(r.stk_co_rate))+'</td><td>'+escapeHtml(perTen(r.cash_div))+escapeHtml(chartCurrencyName)+'</td><td>'+escapeHtml(displayDate(r.record_date))+'</td><td>'+escapeHtml(displayDate(r.ex_date))+'</td><td>'+escapeHtml(r.div_proc||'--')+'</td><td>'+escapeHtml(reportPeriod(r.end_date))+'</td><td>'+escapeHtml(amountLabel(amountValue(r.amount)))+'</td><td>'+escapeHtml(amountLabel(amountValue(r.profit)))+'</td><td>'+escapeHtml(stockAnalysisPercent(r.payout_ratio))+'</td>'+annual+'</tr>';}).join('');
      var hkNote=historyIsHk?'<div class="stock-analysis-history-note">港股分红接口未提供送股、转增与股权登记日，对应列以“--”显示；分红金额与除净日来自官方接口。</div>':'';
      return '<h4 class="stock-analysis-history-title">历史分红记录</h4>'+hkNote+'<div class="biz-table-scroll stock-analysis-history-wrap"><table class="biz-table stock-analysis-table stock-analysis-history"><thead><tr><th rowspan="2">公告日期</th><th colspan="3">分红方案（每10股）</th><th rowspan="2"'+hkFieldTitle+'>股权登记日</th><th rowspan="2">除权除息日</th><th rowspan="2">状态</th><th rowspan="2">财报时间</th><th rowspan="2">分红总金额</th><th rowspan="2">归母净利润</th><th rowspan="2">分红率</th><th rowspan="2">年度分红率</th></tr><tr><th'+hkFieldTitle+'>送股</th><th'+hkFieldTitle+'>转增</th><th>分红</th></tr></thead><tbody>'+body+'</tbody></table></div>';
    }
    function bindFilters(){
      DateRangeControl.bind(el,{id:'stock-analysis-dividend-range',onChange:function(nextRange){renderStabilityChart(s,nextRange);}});
    }
    if(!rows.length){el.innerHTML=controls()+summary()+'<div class="stock-analysis-chart-empty">所选时间内暂无年度数据</div>'+historyTable();if(window.BusinessTable)window.BusinessTable.attach(el,{page:'#main-stock-analysis',top:'.nav',sticky:true});bindFilters();return;}

    var amounts=[];
    rows.forEach(function(r){var p=amountValue(r.profit),d=amountValue(r.dividend);if(p!==null)amounts.push(p);if(d!==null)amounts.push(d);});
    var minAmount=Math.min.apply(null,amounts.concat([0])),maxAmount=Math.max.apply(null,amounts.concat([0]));if(minAmount===maxAmount)maxAmount=minAmount+1;
    var ratios=rows.map(function(r){return amountValue(r.payout_ratio);}).filter(function(v){return v!==null;}),minRatio=Math.min.apply(null,ratios.concat([0])),maxRatio=Math.max.apply(null,ratios.concat([1]));if(minRatio===maxRatio)maxRatio=minRatio+1;
    // #215/#216：左右轴按实际刻度文本动态留白，且 20 年及以内自适应容器宽度避免右轴百分比被容器右边缘裁剪；超长区间再开启横向滚动并抽稀年份标签防重叠。
    var leftLabels=[],rightLabels=[],maxLeftLen=0,maxRightLen=0;
    for(var g0=0;g0<=4;g0++){
      var av0=maxAmount-(maxAmount-minAmount)*g0/4,rv0=maxRatio-(maxRatio-minRatio)*g0/4;
      var lLbl=stockAnalysisNumber(av0/1e8,1),rLbl=stockAnalysisNumber(rv0*100,0)+'%';
      leftLabels.push(lLbl);rightLabels.push(rLbl);
      if(lLbl.length>maxLeftLen)maxLeftLen=lLbl.length;
      if(rLbl.length>maxRightLen)maxRightLen=rLbl.length;
    }
    var left=Math.max(58,Math.ceil(maxLeftLen*7.5)+16),right=Math.max(58,Math.ceil(maxRightLen*7.5)+18);
    var rawContainerW=(el&&el.clientWidth>0)?el.clientWidth:((window.ChartInteraction&&ChartInteraction.width)?ChartInteraction.width(el,960):960);
    var containerW=Math.max(320,rawContainerW-18);
    var minYearW=rows.length<=10?58:rows.length<=20?36:rows.length<=30?28:24;
    var minChartW=rows.length*minYearW+left+right;
    var W=Math.max(containerW,minChartW),needsScroll=minChartW>containerW,H=310,top=28,bottom=42,plotW=W-left-right,plotH=H-top-bottom;
    function yAmount(v){return top+(maxAmount-v)/(maxAmount-minAmount)*plotH;}function yRatio(v){return top+(maxRatio-v)/(maxRatio-minRatio)*plotH;}
    var zeroY=yAmount(0),group=plotW/rows.length,barW=Math.max(5,Math.min(24,group*.28)),yearLabelStep=group<34?Math.ceil(36/group):1,svg=[],hits=[];
    for(var g=0;g<=4;g++){var gy=top+plotH*g/4;svg.push('<line class="grid" x1="'+left+'" y1="'+gy+'" x2="'+(W-right)+'" y2="'+gy+'"/><text x="'+(left-7)+'" y="'+(gy+4)+'" text-anchor="end">'+escapeHtml(leftLabels[g])+'</text><text x="'+(W-right+8)+'" y="'+(gy+4)+'" text-anchor="start">'+escapeHtml(rightLabels[g])+'</text>');}
    svg.push('<line class="axis" x1="'+left+'" y1="'+zeroY+'" x2="'+(W-right)+'" y2="'+zeroY+'"/>');var points=[];
    rows.forEach(function(r,i){var cx=left+group*(i+.5),profit=amountValue(r.profit),dividend=amountValue(r.dividend),ratio=amountValue(r.payout_ratio);function bar(value,x,cls){if(value===null||value===0)return;var y=yAmount(value),h=Math.max(1,Math.abs(zeroY-y));svg.push('<rect class="'+cls+'" x="'+x+'" y="'+Math.min(y,zeroY)+'" width="'+barW+'" height="'+h+'"/>');}bar(profit,cx-barW-2,'profit');bar(dividend,cx+2,'dividend');if(yearLabelStep<=1||i%yearLabelStep===0||i===rows.length-1){svg.push('<text x="'+cx+'" y="'+(H-18)+'" text-anchor="middle">'+escapeHtml(r.year)+'</text>');}if(ratio!==null)points.push({x:cx,y:yRatio(ratio)});hits.push('<rect class="year-hit" data-year-index="'+i+'" x="'+(left+group*i)+'" y="'+top+'" width="'+group+'" height="'+plotH+'"/>');});
    if(points.length)svg.push('<polyline class="ratio" points="'+points.map(function(p){return p.x+','+p.y;}).join(' ')+'"/>'+points.map(function(p){return '<circle class="ratio-dot" cx="'+p.x+'" cy="'+p.y+'" r="4"/>';}).join(''));svg=svg.concat(hits);
    var ratioColor=(window.SiteChartTheme?window.SiteChartTheme.get().chart1:'#2563eb');
    var legend='<div class="stock-analysis-chart-legend"><span><i class="profit-swatch"></i>归母净利润</span><span><i class="dividend-swatch"></i>现金分红</span><span><i data-style="height:2px;background:'+ratioColor+'"></i>分红率</span></div>';
    var svgSizeAttr=needsScroll?(' data-style="width:'+W+'px;min-width:'+W+'px"'):' data-style="width:100%"';
    var oldTooltip=document.querySelector('.stock-analysis-chart-tooltip[data-stock-analysis-tooltip]');if(oldTooltip)oldTooltip.remove();el.innerHTML=controls()+summary()+'<div class="stock-analysis-chart">'+legend+'<svg viewBox="0 0 '+W+' '+H+'"'+svgSizeAttr+' role="img" aria-label="盈利与分红稳定性图表">'+svg.join('')+'</svg><div class="stock-analysis-chart-tooltip app-tooltip" data-stock-analysis-tooltip="1"></div></div>'+historyTable();if(window.BusinessTable)window.BusinessTable.attach(el,{page:'#main-stock-analysis',top:'.nav',sticky:true});bindFilters();if(window.ChartInteraction&&ChartInteraction.watch){ChartInteraction.watch(el,function(){renderStabilityChart(s,range);});}
    var chart=el.querySelector('.stock-analysis-chart'),tooltip=el.querySelector('.stock-analysis-chart-tooltip');document.body.appendChild(tooltip);
    function tooltipHtml(r){var details=(r.dividend_details||[]).filter(function(d){return (amountValue(d.amount)||0)>0||(amountValue(d.cash_div)!=null?amountValue(d.cash_div):amountValue(d.cash_per_share))>0;}),html='<strong>'+escapeHtml(r.year+'年报'+(r.report_ann_date?'（于'+displayDate(r.report_ann_date)+'公告）':''))+'</strong><div class="tip-row"><i class="tip-color profit-swatch" ></i><span>归母净利润：'+escapeHtml(amountLabel(amountValue(r.profit)))+'</span></div><div class="tip-row"><i class="tip-color dividend-swatch" ></i><span>分红总金额：'+escapeHtml(amountLabel(amountValue(r.dividend)))+'</span></div>';if(details.length)details.forEach(function(d){var cps=d.cash_div!=null?d.cash_div:d.cash_per_share;html+='<div class="tip-detail">'+escapeHtml((d.div_proc?d.div_proc+' · ':'')+displayDate(d.ex_date||d.pay_date||d.ann_date)+' 每股分红'+stockAnalysisNumber(cps,4)+chartCurrencyName+'，总分红：'+amountLabel(amountValue(d.amount)))+'</div>';});else html+='<div class="tip-detail">本年度无现金分红记录</div>';return html+'<div class="tip-row"><i class="tip-color" data-style="background:'+ratioColor+'"></i><span>分红率：'+escapeHtml(stockAnalysisPercent(r.payout_ratio))+'</span></div>';}
    Array.prototype.forEach.call(el.querySelectorAll('.year-hit'),function(hit){ChartInteraction.bind(hit,tooltip,function(){tooltip.innerHTML=tooltipHtml(rows[Number(hit.getAttribute('data-year-index'))]);tooltip.style.display='block';},function(){tooltip.style.display='none';});});
  }
  window.stockAnalysisRenderStability=renderStabilityChart;
})();

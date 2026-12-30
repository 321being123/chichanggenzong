(function(window,document){'use strict';
var active=null,watched=new Map(),pending=false;
function hide(){if(active){active.hide();active=null;}}
function place(tip,e){tip.style.position='fixed';tip.style.maxWidth=Math.max(160,window.innerWidth-24)+'px';var r=tip.getBoundingClientRect();tip.style.left=Math.max(8,Math.min(e.clientX+12,window.innerWidth-r.width-8))+'px';tip.style.top=Math.max(8,Math.min(e.clientY+16,window.innerHeight-r.height-8))+'px';}
function bind(target,tip,show,dismiss){
if(!target||!tip)return;var start=null;
function close(){if(dismiss)dismiss();else{tip.hidden=true;tip.style.display='none';}}
function open(e){if(target.closest('.mv-dragging'))return;hide();tip.hidden=false;show.call(target,e);place(tip,e);active={target:target,hide:close};}
target.addEventListener('mousemove',open);
target.addEventListener('mouseleave',function(){if(active&&active.target===target)hide();});
target.addEventListener('pointerdown',function(e){if(e.pointerType!=='mouse')start={x:e.clientX,y:e.clientY};});
target.addEventListener('pointerup',function(e){if(start&&Math.hypot(e.clientX-start.x,e.clientY-start.y)<10)open(e);start=null;});
target.addEventListener('pointercancel',function(){start=null;hide();});
}
function adapt(t,tip){if(!t||!tip||!t.onmousemove)return;var s=t.onmousemove,d=t.onmouseleave;t.onmousemove=null;t.onmouseleave=null;bind(t,tip,s,d);}
function width(r,d){var s=r&&r.clientWidth;return window.innerWidth<=760&&s>0?Math.max(240,s):d;}
function refresh(){
if(pending)return;pending=true;
window.requestAnimationFrame(function(){
pending=false;hide();
watched.forEach(function(it,r){
if(!r.isConnected){watched.delete(r);if(observer)observer.unobserve(r);return;}
if(!r.clientWidth)return;var k=r.clientWidth+':'+(window.innerWidth<=760);
if(k!==it.key){
var ins=Array.from(r.querySelectorAll('input[id],select[id],textarea[id]')).map(function(el){return{id:el.id,value:el.value,checked:el.checked};});
var f=r.contains(document.activeElement)?document.activeElement.id:null;it.key=k;it.render();
ins.forEach(function(v){var el=document.getElementById(v.id);if(el&&r.contains(el)){el.value=v.value;el.checked=v.checked;}});
if(f){var nx=document.getElementById(f);if(nx)nx.focus({preventScroll:true});}
}});});
}
var observer=window.ResizeObserver?new ResizeObserver(refresh):null;
function watch(r,fn){if(!r)return;if(!watched.has(r)&&observer)observer.observe(r);watched.set(r,{key:r.clientWidth+':'+(window.innerWidth<=760),render:fn});}
  function esc(t){return String(t==null?'':t).replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
  function estW(t,s){var w=0,i=0;t=String(t==null?'':t);for(;i<t.length;i++)w+=t.charCodeAt(i)>255?s:s*.6;return w;}
  function validPoints(pts){
    var out=[];
    if(!Array.isArray(pts)||!pts.length)return out;
    for(var i=0;i<pts.length;i++){
      var p=pts[i];if(!p)continue;var r=p.value;if(r===null||r===undefined||r==='')continue;
      var v=Number(r),x=Number(p.x),y=Number(p.y);
      if(!Number.isFinite(v)||!Number.isFinite(x)||!Number.isFinite(y))continue;
      out.push({x:x,y:y,value:v,index:p.index!=null?p.index:i,label:p.label||''});
    }
    return out;
  }
  // 将连续近似相等的平台合并为单个代表点，避免 100% / 99.98% 或平顶相邻点重复标注。
  function collapsePlateaus(pts, eps){
    var runs=[];
    for(var i=0;i<pts.length;i++){
      var cur=pts[i];
      if(!runs.length||Math.abs(cur.value-runs[runs.length-1].value)>eps){
        runs.push({value:cur.value,rep:cur,start:i,end:i,count:1});
      }else{
        var r=runs[runs.length-1];r.end=i;r.count+=1;
      }
    }
    return runs;
  }
  function findExtrema(pts, opts){
    return findKeyPoints(pts, opts);
  }
  // 五类关键点：最高、次高（独立局部波峰）、最低、次低（独立局部波谷）、最新。
  function findKeyPoints(pts, opts){
    var clean=validPoints(pts);if(!clean.length)return null;
    opts=opts||{};
    var lo=clean[0],hi=clean[0];
    for(var i=1;i<clean.length;i++){
      if(clean[i].value>hi.value)hi=clean[i];
      if(clean[i].value<lo.value)lo=clean[i];
    }
    var latest=clean[clean.length-1];
    var span=hi.value-lo.value;
    var same=span===0||hi===lo;
    var eps=opts.plateauEps!=null?opts.plateauEps:(span>0?span*1e-4:0);
    var minSepIdx=opts.minSeparation!=null?opts.minSeparation:Math.max(1,Math.floor(clean.length*0.04));
    var runs=collapsePlateaus(clean,eps);
    var peaks=[],troughs=[];
    for(var r=0;r<runs.length;r++){
      var prev=r>0?runs[r-1]:null,next=r<runs.length-1?runs[r+1]:null;
      if(prev&&next&&runs[r].value>prev.value&&runs[r].value>next.value)peaks.push(runs[r].rep);
      else if(!prev&&next&&runs[r].value>next.value)peaks.push(runs[r].rep);
      else if(prev&&!next&&runs[r].value>prev.value)peaks.push(runs[r].rep);
      if(prev&&next&&runs[r].value<prev.value&&runs[r].value<next.value)troughs.push(runs[r].rep);
      else if(!prev&&next&&runs[r].value<next.value)troughs.push(runs[r].rep);
      else if(prev&&!next&&runs[r].value<prev.value)troughs.push(runs[r].rep);
    }
    function pickSecondary(cands, primary, descending){
      var sorted=cands.filter(function(p){
        return Math.abs(p.index-primary.index)>=minSepIdx && Math.abs(p.value-primary.value)>eps;
      }).sort(function(a,b){return descending?(b.value-a.value):(a.value-b.value);});
      return sorted.length?sorted[0]:null;
    }
    var secondMax=same?null:pickSecondary(peaks,hi,true);
    var secondMin=same?null:pickSecondary(troughs,lo,false);
    // 防止次高与次低落在同一极近索引上导致信息重叠
    if(secondMax&&secondMin&&Math.abs(secondMax.index-secondMin.index)<minSepIdx&&Math.abs(secondMax.value-secondMin.value)<=eps){
      secondMin=null;
    }
    return {
      max:hi,min:lo,secondMax:secondMax,secondMin:secondMin,latest:latest,
      same:same,count:clean.length,points:clean
    };
  }
  function extTheme(o){
    var th=window.SiteChartTheme?window.SiteChartTheme.get():null;
    return{
      fs:o.fontSize!=null?o.fontSize:11,
      max:o.colorMax||(th&&th.up)||'#dc2626',
      secondMax:o.colorSecondMax||o.colorMax||(th&&th.up)||'#ef4444',
      min:o.colorMin||(th&&th.down)||'#15803d',
      secondMin:o.colorSecondMin||o.colorMin||(th&&th.down)||'#16a34a',
      latest:o.colorLatest||(th&&th.primary)||'#2563eb',
      same:o.colorSame||(th&&th.textSecondary)||'#475569',
      halo:o.halo||(th&&th.bgSurface)||'#ffffff',
      leader:o.leaderColor||(th&&th.borderStrong)||'#94a3b8',
      font:(th&&th.fontSans)||'sans-serif'
    };
  }
  function fmtExt(v,p,o){return o&&typeof o.format==='function'?String(o.format(v,p)):Number(v).toFixed(o&&o.digits!=null?o.digits:2)+((o&&o.suffix)||'');}
  function boxX(x,w,a){return a==='start'?[x,x+w]:(a==='end'?[x-w,x]:[x-w/2,x+w/2]);}
  function rectOf(tx,ty,w,fs,anchor){
    var xs=boxX(tx,w,anchor);
    return {l:xs[0]-2,r:xs[1]+2,t:ty-fs-1,b:ty+3};
  }
  function rectsOverlap(a,b,gap){
    gap=gap!=null?gap:2;
    return a.l<b.r+gap && b.l<a.r+gap && a.t<b.b+gap && b.t<a.b+gap;
  }
  function distPtSeg(px,py,x1,y1,x2,y2){
    var dx=x2-x1,dy=y2-y1,len2=dx*dx+dy*dy;
    if(len2===0)return Math.hypot(px-x1,py-y1);
    var t=Math.max(0,Math.min(1,((px-x1)*dx+(py-y1)*dy)/len2));
    return Math.hypot(px-(x1+t*dx),py-(y1+t*dy));
  }
  // 检测候选标签矩形是否穿过任何可见曲线段（使用采样点 + 线段近似）。
  function rectHitsCurve(rect, segments){
    if(!segments||!segments.length)return false;
    var cx=(rect.l+rect.r)/2,cy=(rect.t+rect.b)/2;
    var probes=[[cx,cy],[rect.l+2,cy],[rect.r-2,cy]];
    for(var i=0;i<segments.length;i++){
      var s=segments[i];
      if(s.maxX<rect.l||s.minX>rect.r||s.maxY<rect.t||s.minY>rect.b)continue;
      if(s.x1>=rect.l&&s.x1<=rect.r&&s.y1>=rect.t&&s.y1<=rect.b)return true;
      if(s.x2>=rect.l&&s.x2<=rect.r&&s.y2>=rect.t&&s.y2<=rect.b)return true;
      for(var j=0;j<probes.length;j++){
        if(distPtSeg(probes[j][0],probes[j][1],s.x1,s.y1,s.x2,s.y2)<3)return true;
      }
    }
    return false;
  }
  function buildSegments(seriesList){
    var segs=[];
    for(var i=0;i<seriesList.length;i++){
      var pts=seriesList[i].points||[];
      for(var j=1;j<pts.length;j++){
        var a=pts[j-1],b=pts[j];
        segs.push({
          x1:a.x,y1:a.y,x2:b.x,y2:b.y,
          minX:Math.min(a.x,b.x),maxX:Math.max(a.x,b.x),
          minY:Math.min(a.y,b.y),maxY:Math.max(a.y,b.y)
        });
      }
    }
    return segs;
  }
  function buildCandidatesForKeyPoints(kp, opts, seriesColor, seriesIdx){
    var cands=[];
    var showLatest=opts.showLatest!==false;
    var showSecondary=opts.showSecondary!==false;
    var prefixMax=opts.prefixMax!=null?opts.prefixMax:'高 ';
    var prefixMin=opts.prefixMin!=null?opts.prefixMin:'低 ';
    var prefixSmax=opts.prefixSecondMax!=null?opts.prefixSecondMax:'次高 ';
    var prefixSmin=opts.prefixSecondMin!=null?opts.prefixSecondMin:'次低 ';
    var prefixLatest=opts.prefixLatest!=null?opts.prefixLatest:'最新 ';
    var prefixSame=opts.prefixSame!=null?opts.prefixSame:'高/低 ';
    var sameAs=function(a,b){return a&&b&&a.index===b.index;};
    if(kp.same){
      var txt=(showLatest&&sameAs(kp.latest,kp.max)?'最新·':'')+prefixSame+fmtExt(kp.max.value,kp.max,opts);
      cands.push({kind:'same',polarity:'above',priority:1,pt:kp.max,text:txt,color:seriesColor||null,seriesIdx:seriesIdx});
      return cands;
    }
    var latestMerged=false;
    var maxTxt=(showLatest&&sameAs(kp.latest,kp.max)?(latestMerged=true,'最新·高 '):prefixMax)+fmtExt(kp.max.value,kp.max,opts);
    cands.push({kind:'max',polarity:'above',priority:1,pt:kp.max,text:maxTxt,color:seriesColor||null,seriesIdx:seriesIdx});
    var minTxt=(showLatest&&sameAs(kp.latest,kp.min)?(latestMerged=true,'最新·低 '):prefixMin)+fmtExt(kp.min.value,kp.min,opts);
    cands.push({kind:'min',polarity:'below',priority:1,pt:kp.min,text:minTxt,color:seriesColor||null,seriesIdx:seriesIdx});
    if(showSecondary&&kp.secondMax){
      var smTxt=(showLatest&&sameAs(kp.latest,kp.secondMax)?(latestMerged=true,'最新·次高 '):prefixSmax)+fmtExt(kp.secondMax.value,kp.secondMax,opts);
      cands.push({kind:'secondMax',polarity:'above',priority:3,pt:kp.secondMax,text:smTxt,color:seriesColor||null,seriesIdx:seriesIdx});
    }
    if(showSecondary&&kp.secondMin){
      var snTxt=(showLatest&&sameAs(kp.latest,kp.secondMin)?(latestMerged=true,'最新·次低 '):prefixSmin)+fmtExt(kp.secondMin.value,kp.secondMin,opts);
      cands.push({kind:'secondMin',polarity:'below',priority:3,pt:kp.secondMin,text:snTxt,color:seriesColor||null,seriesIdx:seriesIdx});
    }
    if(showLatest&&kp.latest&&!latestMerged){
      cands.push({kind:'latest',polarity:'right',priority:0,pt:kp.latest,text:prefixLatest+fmtExt(kp.latest.value,kp.latest,opts),color:seriesColor||null,seriesIdx:seriesIdx});
    }
    return cands;
  }
  function clampX(tx,w,anchor,b,pad){
    var minL=b.left+pad,maxR=b.right-pad;
    if(anchor==='start')return Math.max(minL,Math.min(maxR-w,tx));
    if(anchor==='end')return Math.max(minL+w,Math.min(maxR,tx));
    return Math.max(minL+w/2,Math.min(maxR-w/2,tx));
  }
  function layoutChartAnnotations(seriesList, b, opts){
    opts=opts||{};
    var fs=opts.fontSize!=null?opts.fontSize:11;
    var pad=opts.edgePad!=null?opts.edgePad:4;
    var plotW=b.right-b.left;
    var isCompact=opts.mobile===true||plotW<420;
    var topY=b.top+fs+2,botY=b.bottom-4;
    var allSeries=[];
    var candidates=[];
    for(var s=0;s<seriesList.length;s++){
      var entry=seriesList[s];
      var kp=entry.kp||findKeyPoints(entry.points||entry.pts||[],entry.options||opts);
      if(!kp||!kp.count)continue;
      if(kp.same&&opts.showConstant===false)continue;
      allSeries.push({points:kp.points||[]});
      var cs=buildCandidatesForKeyPoints(kp,Object.assign({},opts,entry.options||{}),entry.color||null,s);
      for(var c=0;c<cs.length;c++)candidates.push(cs[c]);
    }
    // 优先级排序：最新点 > 最高/最低 > 次高/次低
    candidates.sort(function(a,b2){return a.priority-b2.priority;});
    var segments=buildSegments(allSeries);
    var placed=[],out=[];
    for(var i=0;i<candidates.length;i++){
      var cd=candidates[i];
      var w=estW(cd.text,fs);
      var trials=[];
      var baseOffsets=[8,22,36];
      if(cd.polarity==='above'){
        // 高点严格保持在曲线上方；空间极窄时仍优先横向避让而非翻到下方。
        for(var k=0;k<baseOffsets.length;k++){
          var oy=Math.max(topY,cd.pt.y-baseOffsets[k]);
          trials.push({tx:clampX(cd.pt.x,w,'middle',b,pad),ty:oy,anchor:'middle'});
          trials.push({tx:clampX(cd.pt.x+10,w,'start',b,pad),ty:oy,anchor:'start'});
          trials.push({tx:clampX(cd.pt.x-10,w,'end',b,pad),ty:oy,anchor:'end'});
        }
      }else if(cd.polarity==='below'){
        // 低点严格保持在曲线下方；空间极窄时仍优先横向避让而非翻到上方。
        for(var m=0;m<baseOffsets.length;m++){
          var by=Math.min(botY,cd.pt.y+fs+baseOffsets[m]-2);
          trials.push({tx:clampX(cd.pt.x,w,'middle',b,pad),ty:by,anchor:'middle'});
          trials.push({tx:clampX(cd.pt.x+10,w,'start',b,pad),ty:by,anchor:'start'});
          trials.push({tx:clampX(cd.pt.x-10,w,'end',b,pad),ty:by,anchor:'end'});
        }
      }else{
        // 最新点右侧优先，右侧空间不足时退回左侧或略微上/下偏移。
        var midY=Math.max(topY,Math.min(botY,cd.pt.y+fs*0.35));
        if(cd.pt.x+8+w<=b.right-pad){
          trials.push({tx:cd.pt.x+8,ty:midY,anchor:'start'});
        }
        trials.push({tx:clampX(cd.pt.x-8,w,'end',b,pad),ty:Math.max(topY,cd.pt.y-8),anchor:'end'});
        trials.push({tx:clampX(cd.pt.x-8,w,'end',b,pad),ty:Math.min(botY,cd.pt.y+fs+6),anchor:'end'});
      }
      var chosen=null,fallback=null;
      for(var t=0;t<trials.length;t++){
        var tr=trials[t],rect=rectOf(tr.tx,tr.ty,w,fs,tr.anchor);
        var hitLabel=false;
        for(var p=0;p<placed.length;p++){if(rectsOverlap(rect,placed[p],2)){hitLabel=true;break;}}
        if(!hitLabel&&!fallback)fallback={tr:tr,rect:rect};
        if(!hitLabel&&!rectHitsCurve(rect,segments)){chosen={tr:tr,rect:rect};break;}
      }
      // 紧凑/手机端若次要标签仍发生碰撞则跳过，保证最新/最高/最低清晰可读。
      if(!chosen&&!fallback){
        if(isCompact||cd.priority>=3)continue;
        var def=trials[0];chosen={tr:def,rect:rectOf(def.tx,def.ty,w,fs,def.anchor)};
      }else if(!chosen){
        if(isCompact&&cd.priority>=3)continue;
        chosen=fallback;
      }
      placed.push(chosen.rect);
      var dist=Math.hypot(chosen.tr.tx-cd.pt.x,chosen.tr.ty-cd.pt.y);
      var leader=null;
      if(dist>18){
        var lx=chosen.tr.anchor==='start'?chosen.rect.l:(chosen.tr.anchor==='end'?chosen.rect.r:(chosen.rect.l+chosen.rect.r)/2);
        var ly=(chosen.rect.t+chosen.rect.b)/2;
        leader={x1:cd.pt.x,y1:cd.pt.y,x2:lx,y2:ly};
      }
      out.push({
        kind:cd.kind,polarity:cd.polarity,pt:cd.pt,text:cd.text,
        tx:chosen.tr.tx,ty:chosen.tr.ty,anchor:chosen.tr.anchor,
        color:cd.color,leader:leader,seriesIdx:cd.seriesIdx
      });
    }
    return out;
  }
  function layExtrema(ex,b,o,fs){
    o=o||{};
    var kp=ex&&ex.latest?ex:(ex&&ex.max?{
      max:ex.max,min:ex.min,secondMax:ex.secondMax||null,secondMin:ex.secondMin||null,
      latest:ex.latest||null,same:ex.same,count:ex.count||1,points:ex.points||[]
    }:null);
    if(!kp)return [];
    return layoutChartAnnotations([{kp:kp}],b,Object.assign({},o,{fontSize:fs}));
  }
  function renderSvgExtremaLabels(exOrList,b,o){
    if(!exOrList||!b)return '';o=o||{};
    var t=extTheme(o),r=o.markerRadius!=null?o.markerRadius:3,cls=esc(o.cls||'chart-extrema-label'),h=esc(t.halo),leaderColor=esc(t.leader);
    var items=[];
    if(Array.isArray(exOrList)){
      items=layoutChartAnnotations(exOrList,b,Object.assign({},o,{fontSize:t.fs}));
    }else{
      if(exOrList.same&&o.showConstant===false)return '';
      items=layExtrema(exOrList,b,o,t.fs);
    }
    if(!items.length)return '';
    var out=['<g class="chart-extrema-group" aria-hidden="true">'];
    for(var i=0;i<items.length;i++){
      var it=items[i],c=esc(it.color||t[it.kind]||t.same);
      if(it.leader){
        out.push('<line class="chart-extrema-leader" x1="'+it.leader.x1.toFixed(1)+'" y1="'+it.leader.y1.toFixed(1)+'" x2="'+it.leader.x2.toFixed(1)+'" y2="'+it.leader.y2.toFixed(1)+'" stroke="'+leaderColor+'" stroke-width="1" stroke-dasharray="2 2"/>');
      }
      if(r>0)out.push('<circle cx="'+it.pt.x.toFixed(1)+'" cy="'+it.pt.y.toFixed(1)+'" r="'+r+'" fill="'+c+'" stroke="'+h+'" stroke-width="1.5"/>');
      out.push('<text class="'+cls+'" data-extremum="'+esc(it.kind)+'" x="'+it.tx.toFixed(1)+'" y="'+it.ty.toFixed(1)+'" text-anchor="'+it.anchor+'" font-size="'+t.fs+'" font-weight="600" fill="'+c+'" paint-order="stroke" stroke="'+h+'" stroke-width="3" stroke-linejoin="round">'+esc(it.text)+'</text>');
    }
    out.push('</g>');return out.join('');
  }
  var chartJsExtremaPlugin={id:'chartJsExtrema',afterDatasetsDraw:function(ch,_a,po){
    if(!po||!po.enabled||!ch||!ch.ctx||!ch.chartArea||(ch.config&&ch.config.type!=='line'))return;
    var datasets=(ch.data&&ch.data.datasets)||[];
    var indices=po.multiSeries?datasets.map(function(_,idx){return idx;}):[po.datasetIndex!=null?po.datasetIndex:0];
    var seriesList=[];
    for(var s=0;s<indices.length;s++){
      var di=indices[s],ds=datasets[di],m=typeof ch.getDatasetMeta==='function'?ch.getDatasetMeta(di):null;
      if(!ds||!m||m.hidden||!Array.isArray(m.data)||!Array.isArray(ds.data))continue;
      if(ds.type&&ds.type!=='line')continue;
      for(var pts=[],i=0;i<ds.data.length;i++){var el=m.data[i],raw=ds.data[i];if(el&&raw!==null&&raw!==undefined&&raw!=='')pts.push({x:el.x,y:el.y,value:Number(raw),index:i});}
      var kp=findKeyPoints(pts,po);
      if(!kp||kp.count<2)continue;
      seriesList.push({kp:kp,color:po.multiSeries?(ds.borderColor||null):null,options:po});
    }
    if(!seriesList.length)return;
    var t=extTheme(po),items=layoutChartAnnotations(seriesList,ch.chartArea,Object.assign({},po,{fontSize:t.fs})),ctx=ch.ctx;
    ctx.save();ctx.font='600 '+t.fs+'px '+t.font;ctx.textBaseline='alphabetic';ctx.lineJoin='round';
    for(var k=0;k<items.length;k++){
      var it=items[k],c=it.color||t[it.kind]||t.same;
      if(it.leader){
        ctx.save();ctx.strokeStyle=t.leader;ctx.lineWidth=1;ctx.setLineDash([2,2]);
        ctx.beginPath();ctx.moveTo(it.leader.x1,it.leader.y1);ctx.lineTo(it.leader.x2,it.leader.y2);ctx.stroke();ctx.restore();
      }
      ctx.fillStyle=c;ctx.beginPath();ctx.arc(it.pt.x,it.pt.y,3,0,Math.PI*2);ctx.fill();
      ctx.strokeStyle=t.halo;ctx.lineWidth=1.5;ctx.stroke();
      ctx.textAlign=it.anchor==='start'?'left':(it.anchor==='end'?'right':'center');
      ctx.lineWidth=3;ctx.strokeText(it.text,it.tx,it.ty);ctx.fillText(it.text,it.tx,it.ty);
    }
    ctx.restore();
  }};
  document.addEventListener('pointerdown', function (e) { if (active && !active.target.contains(e.target)) hide(); });
  document.addEventListener('scroll', hide, true);
  window.addEventListener('resize', refresh);
  window.ChartInteraction = {
    bind: bind, adapt: adapt, place: place, width: width, watch: watch, hide: hide,
    findExtrema: findExtrema, findKeyPoints: findKeyPoints,
    layoutChartAnnotations: layoutChartAnnotations,
    renderSvgExtremaLabels: renderSvgExtremaLabels, chartJsExtremaPlugin: chartJsExtremaPlugin
  };
})(window, document);

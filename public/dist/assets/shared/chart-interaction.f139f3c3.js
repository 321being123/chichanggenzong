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
  function findExtrema(pts){
    if(!Array.isArray(pts)||!pts.length)return null;
    var lo=null,hi=null,n=0,i=0,p,r,v,x,y,o;
    for(;i<pts.length;i++){
      p=pts[i];if(!p)continue;r=p.value;if(r===null||r===undefined||r==='')continue;
      v=Number(r);x=Number(p.x);y=Number(p.y);if(!Number.isFinite(v)||!Number.isFinite(x)||!Number.isFinite(y))continue;
      o={x:x,y:y,value:v,index:p.index!=null?p.index:i,label:p.label||''};n++;
      if(!hi||v>hi.value)hi=o;if(!lo||v<lo.value)lo=o;
    }
    return n?{max:hi,min:lo,same:hi.value===lo.value||hi===lo,count:n}:null;
  }
  function extTheme(o){
    var th=window.SiteChartTheme?window.SiteChartTheme.get():null;
    return{fs:o.fontSize!=null?o.fontSize:11,max:o.colorMax||(th&&th.up)||'#dc2626',min:o.colorMin||(th&&th.down)||'#15803d',same:o.colorSame||(th&&th.textSecondary)||'#475569',halo:o.halo||(th&&th.bgSurface)||'#ffffff',font:(th&&th.fontSans)||'sans-serif'};
  }
  function fmtExt(v,p,o){return o&&typeof o.format==='function'?String(o.format(v,p)):Number(v).toFixed(o&&o.digits!=null?o.digits:2)+((o&&o.suffix)||'');}
  function boxX(x,w,a){return a==='start'?[x,x+w]:(a==='end'?[x-w,x]:[x-w/2,x+w/2]);}
  function layX(px,w,b,pad){var h=w/2;return px-b.left<h+6?{tx:Math.max(b.left+pad,px),anchor:'start'}:(b.right-px<h+6?{tx:Math.min(b.right-pad,px),anchor:'end'}:{tx:px,anchor:'middle'});}
  function layY(py,up,fs,b){var top=b.top+fs+2,bot=b.bottom-4;return up?(py-8>=top?py-8:Math.min(bot,Math.max(top,py+fs+5))):(py+fs+5<=bot?py+fs+5:Math.max(top,Math.min(bot,py-8)));}
  function layExtrema(ex,b,o,fs){
    var pad=o.edgePad!=null?o.edgePad:4,top=b.top+fs+2,bot=b.bottom-4;
    if(ex.same){var st=(o.prefixSame!=null?o.prefixSame:'高/低 ')+fmtExt(ex.max.value,ex.max,o),sw=estW(st,fs),sx=layX(ex.max.x,sw,b,pad);return[{kind:'same',pt:ex.max,text:st,tx:sx.tx,ty:layY(ex.max.y,true,fs,b),anchor:sx.anchor}];}
    var mt=(o.prefixMax!=null?o.prefixMax:'高 ')+fmtExt(ex.max.value,ex.max,o),nt=(o.prefixMin!=null?o.prefixMin:'低 ')+fmtExt(ex.min.value,ex.min,o),mw=estW(mt,fs),nw=estW(nt,fs);
    var mx=layX(ex.max.x,mw,b,pad),nx=layX(ex.min.x,nw,b,pad),my=layY(ex.max.y,true,fs,b),ny=layY(ex.min.y,false,fs,b),gap=fs+3,b1=boxX(mx.tx,mw,mx.anchor),b2=boxX(nx.tx,nw,nx.anchor);
    if(b1[0]<b2[1]+4&&b2[0]<b1[1]+4&&Math.abs(my-ny)<gap){
      var mid=(my+ny)/2,nmy=Math.max(top,Math.min(bot-gap,mid-gap/2)),nny=Math.min(bot,nmy+gap);
      if(Math.abs(nmy-nny)>=gap-.5){my=nmy;ny=nny;}else{mx={tx:b.left+pad,anchor:'start'};nx={tx:b.right-pad,anchor:'end'};}
    }
    return[{kind:'max',pt:ex.max,text:mt,tx:mx.tx,ty:my,anchor:mx.anchor},{kind:'min',pt:ex.min,text:nt,tx:nx.tx,ty:ny,anchor:nx.anchor}];
  }
  function renderSvgExtremaLabels(ex,b,o){
    if(!ex||!b)return '';o=o||{};if(ex.same&&o.showConstant===false)return '';
    var t=extTheme(o),r=o.markerRadius!=null?o.markerRadius:3,cls=esc(o.cls||'chart-extrema-label'),h=esc(t.halo),items=layExtrema(ex,b,o,t.fs),out=['<g class="chart-extrema-group" aria-hidden="true">'];
    for(var i=0;i<items.length;i++){var it=items[i],c=esc(t[it.kind]);if(r>0)out.push('<circle cx="'+it.pt.x.toFixed(1)+'" cy="'+it.pt.y.toFixed(1)+'" r="'+r+'" fill="'+c+'" stroke="'+h+'" stroke-width="1.5"/>');out.push('<text class="'+cls+'" data-extremum="'+it.kind+'" x="'+it.tx.toFixed(1)+'" y="'+it.ty.toFixed(1)+'" text-anchor="'+it.anchor+'" font-size="'+t.fs+'" font-weight="600" fill="'+c+'" paint-order="stroke" stroke="'+h+'" stroke-width="3" stroke-linejoin="round">'+esc(it.text)+'</text>');}
    out.push('</g>');return out.join('');
  }
  var chartJsExtremaPlugin={id:'chartJsExtrema',afterDatasetsDraw:function(ch,_a,po){
    if(!po||!po.enabled||!ch||!ch.ctx||!ch.chartArea||(ch.config&&ch.config.type!=='line'))return;
    var di=po.datasetIndex!=null?po.datasetIndex:0,ds=ch.data&&ch.data.datasets&&ch.data.datasets[di],m=typeof ch.getDatasetMeta==='function'?ch.getDatasetMeta(di):null;
    if(!ds||!m||m.hidden||!Array.isArray(m.data)||!Array.isArray(ds.data))return;
    for(var pts=[],i=0;i<ds.data.length;i++){var el=m.data[i],raw=ds.data[i];if(el&&raw!==null&&raw!==undefined&&raw!=='')pts.push({x:el.x,y:el.y,value:Number(raw),index:i});}
    var ex=findExtrema(pts);if(!ex||ex.count<2)return;
    var t=extTheme(po),items=layExtrema(ex,ch.chartArea,po,t.fs),ctx=ch.ctx;ctx.save();ctx.font='600 '+t.fs+'px '+t.font;ctx.textBaseline='alphabetic';ctx.lineJoin='round';
    for(var k=0;k<items.length;k++){var it=items[k],c=t[it.kind];ctx.fillStyle=c;ctx.beginPath();ctx.arc(it.pt.x,it.pt.y,3,0,Math.PI*2);ctx.fill();ctx.strokeStyle=t.halo;ctx.lineWidth=1.5;ctx.stroke();ctx.textAlign=it.anchor==='start'?'left':(it.anchor==='end'?'right':'center');ctx.lineWidth=3;ctx.strokeText(it.text,it.tx,it.ty);ctx.fillText(it.text,it.tx,it.ty);}
    ctx.restore();
  }};
  document.addEventListener('pointerdown', function (e) { if (active && !active.target.contains(e.target)) hide(); });
  document.addEventListener('scroll', hide, true);
  window.addEventListener('resize', refresh);
  window.ChartInteraction = {
    bind: bind, adapt: adapt, place: place, width: width, watch: watch, hide: hide,
    findExtrema: findExtrema, renderSvgExtremaLabels: renderSvgExtremaLabels, chartJsExtremaPlugin: chartJsExtremaPlugin
  };
})(window, document);

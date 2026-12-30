(function(W){'use strict';
function ew(t,s){var w=0,i=0;t=String(t==null?'':t);for(;i<t.length;i++)w+=t.charCodeAt(i)>255?s:s*.6;return w;}
function esc(t){return String(t==null?'':t).replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
function vp(pts){var o=[],i=0;if(!Array.isArray(pts))return o;for(;i<pts.length;i++){var p=pts[i];if(!p||p.value===null||p.value===undefined||p.value==='')continue;var v=+p.value,x=+p.x,y=+p.y;if(Number.isFinite(v)&&Number.isFinite(x)&&Number.isFinite(y))o.push({x:x,y:y,value:v,index:p.index!=null?p.index:i,label:p.label||''});}return o;}
function findKeyPoints(pts,o){
  var c=vp(pts);if(!c.length)return null;o=o||{};
  var lo=c[0],hi=c[0],i=1,n=c.length;
  for(;i<n;i++){if(c[i].value>hi.value)hi=c[i];if(c[i].value<lo.value)lo=c[i];}
  var lat=c[n-1],sp=hi.value-lo.value,same=!sp||hi===lo;
  var eps=o.plateauEps!=null?o.plateauEps:(sp>0?sp*1e-4:0);
  var sep=o.minSeparation!=null?o.minSeparation:Math.max(1,Math.floor(n*.04));
  var rs=[],pk=[],tr=[];
  for(i=0;i<n;i++){var cur=c[i];if(!rs.length||Math.abs(cur.value-rs[rs.length-1].v)>eps)rs.push({v:cur.value,p:cur});}
  for(i=0;i<rs.length;i++){
    var pv=i?rs[i-1]:null,nx=i<rs.length-1?rs[i+1]:null;
    if((!pv||rs[i].v>pv.v)&&(!nx||rs[i].v>nx.v))pk.push(rs[i].p);
    if((!pv||rs[i].v<pv.v)&&(!nx||rs[i].v<nx.v))tr.push(rs[i].p);
  }
  function pick(a,pr,dn){
    a=a.filter(function(p){return Math.abs(p.index-pr.index)>=sep&&Math.abs(p.value-pr.value)>eps;})
      .sort(function(x,y){return dn?y.value-x.value:x.value-y.value;});
    return a[0]||null;
  }
  var sm=same?null:pick(pk,hi,1),sn=same?null:pick(tr,lo,0);
  if(sm&&sn&&Math.abs(sm.index-sn.index)<sep&&Math.abs(sm.value-sn.value)<=eps)sn=null;
  return {max:hi,min:lo,secondMax:sm,secondMin:sn,latest:lat,same:same,count:n,points:c};
}
function thm(o){
  var t=W.SiteChartTheme?W.SiteChartTheme.get():null;
  return {
    fs:o.fontSize!=null?o.fontSize:11,
    max:o.colorMax||(t&&t.up)||'#dc2626',
    secondMax:o.colorSecondMax||o.colorMax||(t&&t.up)||'#ef4444',
    min:o.colorMin||(t&&t.down)||'#15803d',
    secondMin:o.colorSecondMin||o.colorMin||(t&&t.down)||'#16a34a',
    latest:o.colorLatest||(t&&t.primary)||'#2563eb',
    same:o.colorSame||(t&&t.textSecondary)||'#475569',
    halo:o.halo||(t&&t.bgSurface)||'#fff',
    ldr:o.leaderColor||(t&&t.borderStrong)||'#94a3b8',
    font:(t&&t.fontSans)||'sans-serif'
  };
}
function fmt(v,p,o){return o&&typeof o.format==='function'?String(o.format(v,p)):(+v).toFixed(o&&o.digits!=null?o.digits:2)+((o&&o.suffix)||'');}
function rc(tx,ty,w,fs,a){var l=a==='start'?tx:(a==='end'?tx-w:tx-w/2);return {l:l-2,r:l+w+2,t:ty-fs-1,b:ty+3};}
function ov(a,b,g){return a.l<b.r+g&&b.l<a.r+g&&a.t<b.b+g&&b.t<a.b+g;}
function ds(px,py,x1,y1,x2,y2){var dx=x2-x1,dy=y2-y1,l2=dx*dx+dy*dy,t=l2?Math.max(0,Math.min(1,((px-x1)*dx+(py-y1)*dy)/l2)):0;return Math.hypot(px-x1-t*dx,py-y1-t*dy);}
function hitC(r,sg){
  var cx=(r.l+r.r)/2,cy=(r.t+r.b)/2,i=0;
  for(;i<sg.length;i++){
    var s=sg[i];
    if(s.mx<r.l||s.mn>r.r||s.my<r.t||s.ny>r.b)continue;
    if(ds(cx,cy,s.x1,s.y1,s.x2,s.y2)<4||ds(r.l+2,cy,s.x1,s.y1,s.x2,s.y2)<3||ds(r.r-2,cy,s.x1,s.y1,s.x2,s.y2)<3)return 1;
  }
  return 0;
}
function clampX(x,w,a,b,p){var ml=b.left+p,mr=b.right-p;return a==='start'?Math.max(ml,Math.min(mr-w,x)):(a==='end'?Math.max(ml+w,Math.min(mr,x)):Math.max(ml+w/2,Math.min(mr-w/2,x)));}
function prefAnchor(px,w,b,p){return px-b.left<w/2+6?{tx:Math.max(b.left+p,px),a:'start'}:(b.right-px<w/2+6?{tx:Math.min(b.right-p,px),a:'end'}:{tx:clampX(px,w,'middle',b,p),a:'middle'});}
function layoutChartAnnotations(list,b,o){
  o=o||{};
  var fs=o.fontSize!=null?o.fontSize:11,pad=o.edgePad!=null?o.edgePad:4;
  var cmp=o.mobile===true||b.right-b.left<420;
  var topY=b.top+fs+2,botY=b.bottom-4,sg=[],cd=[],i,j;
  for(i=0;i<list.length;i++){
    var en=list[i],eo=Object.assign({},o,en.options||{}),kp=en.kp||findKeyPoints(en.points||en.pts||[],eo);
    if(!kp||!kp.count||(kp.same&&eo.showConstant===false))continue;
    var pp=kp.points||[];
    for(j=1;j<pp.length;j++){var u=pp[j-1],v=pp[j];sg.push({x1:u.x,y1:u.y,x2:v.x,y2:v.y,mn:Math.min(u.x,v.x),mx:Math.max(u.x,v.x),ny:Math.min(u.y,v.y),my:Math.max(u.y,v.y)});}
    var eq=function(x,y){return x&&y&&x.index===y.index;};
    var sL=eo.showLatest!==false,sS=eo.showSecondary!==false&&!cmp;
    var pM=eo.prefixMax!=null?eo.prefixMax:'高 ',pN=eo.prefixMin!=null?eo.prefixMin:'低 ',pSM=eo.prefixSecondMax!=null?eo.prefixSecondMax:'次高 ',pSN=eo.prefixSecondMin!=null?eo.prefixSecondMin:'次低 ',pLt=eo.prefixLatest!=null?eo.prefixLatest:'最新 ',pSa=eo.prefixSame!=null?eo.prefixSame:'高/低 ';
    if(kp.same){cd.push({k:'same',pl:'above',pr:1,pt:kp.max,tx:(sL&&eq(kp.latest,kp.max)?'最新·':'')+pSa+fmt(kp.max.value,kp.max,eo),c:en.color||null,si:i});continue;}
    var lm=0;
    cd.push({k:'max',pl:'above',pr:1,pt:kp.max,tx:(sL&&eq(kp.latest,kp.max)?(lm=1,'最新·高 '):pM)+fmt(kp.max.value,kp.max,eo),c:en.color||null,si:i});
    cd.push({k:'min',pl:'below',pr:1,pt:kp.min,tx:(sL&&eq(kp.latest,kp.min)?(lm=1,'最新·低 '):pN)+fmt(kp.min.value,kp.min,eo),c:en.color||null,si:i});
    if(sS&&kp.secondMax)cd.push({k:'secondMax',pl:'above',pr:3,pt:kp.secondMax,tx:(sL&&eq(kp.latest,kp.secondMax)?(lm=1,'最新·次高 '):pSM)+fmt(kp.secondMax.value,kp.secondMax,eo),c:en.color||null,si:i});
    if(sS&&kp.secondMin)cd.push({k:'secondMin',pl:'below',pr:3,pt:kp.secondMin,tx:(sL&&eq(kp.latest,kp.secondMin)?(lm=1,'最新·次低 '):pSN)+fmt(kp.secondMin.value,kp.secondMin,eo),c:en.color||null,si:i});
    if(sL&&kp.latest&&!lm)cd.push({k:'latest',pl:'right',pr:0,pt:kp.latest,tx:pLt+fmt(kp.latest.value,kp.latest,eo),c:en.color||null,si:i});
  }
  cd.sort(function(a,z){return a.pr-z.pr||a.si-z.si;});
  var placed=[],out=[];
  for(i=0;i<cd.length;i++){
    var c=cd[i],w=ew(c.tx,fs),tr=[],ax=prefAnchor(c.pt.x,w,b,pad),dy=[8,22,36,52,68],k;
    if(c.pl==='above'){
      for(k=0;k<dy.length;k++){
        var oy=Math.max(topY,Math.min(c.pt.y-4,c.pt.y-dy[k]));
        tr.push({tx:ax.tx,ty:oy,a:ax.a},{tx:clampX(c.pt.x+14,w,'start',b,pad),ty:oy,a:'start'},{tx:clampX(c.pt.x-14,w,'end',b,pad),ty:oy,a:'end'});
      }
    }else if(c.pl==='below'){
      for(k=0;k<dy.length;k++){
        var by=Math.min(botY,Math.max(c.pt.y+fs+2,c.pt.y+fs+dy[k]-2));
        tr.push({tx:ax.tx,ty:by,a:ax.a},{tx:clampX(c.pt.x+14,w,'start',b,pad),ty:by,a:'start'},{tx:clampX(c.pt.x-14,w,'end',b,pad),ty:by,a:'end'});
      }
    }else{
      var my=Math.max(topY,Math.min(botY,c.pt.y+fs*.35));
      if(c.pt.x+8+w<=b.right-pad)tr.push({tx:c.pt.x+8,ty:my,a:'start'});
      for(k=0;k<dy.length;k++){
        var rx=clampX(c.pt.x-8,w,'end',b,pad);
        tr.push({tx:rx,ty:Math.max(topY,c.pt.y-dy[k]),a:'end'},{tx:rx,ty:Math.min(botY,c.pt.y+fs+dy[k]-2),a:'end'});
      }
    }
    var ch=null,fb=null;
    for(k=0;k<tr.length;k++){
      var q=tr[k],r=rc(q.tx,q.ty,w,fs,q.a),hl=0;
      for(j=0;j<placed.length;j++){if(ov(r,placed[j],3)){hl=1;break;}}
      if(hl)continue;
      if(!fb)fb={q:q,r:r};
      if(!hitC(r,sg)){ch={q:q,r:r};break;}
    }
    // 次要标签（次高/次低）若无无碰撞位置则直接跳过，绝不遮挡曲线或其他标签（F-03）。
    if(!ch){if(c.pr>=3||!fb)continue;ch=fb;}
    placed.push(ch.r);
    var l=Math.hypot(ch.q.tx-c.pt.x,ch.q.ty-c.pt.y)>18?{x1:c.pt.x,y1:c.pt.y,x2:ch.q.a==='start'?ch.r.l:(ch.q.a==='end'?ch.r.r:(ch.r.l+ch.r.r)/2),y2:(ch.r.t+ch.r.b)/2}:null;
    out.push({kind:c.k,polarity:c.pl,pt:c.pt,text:c.tx,tx:ch.q.tx,ty:ch.q.ty,anchor:ch.q.a,color:c.c,leader:l,seriesIdx:c.si});
  }
  return out;
}
function renderSvgExtremaLabels(ex,b,o){
  if(!ex||!b)return '';o=o||{};
  var t=thm(o),r=o.markerRadius!=null?o.markerRadius:3,cl=esc(o.cls||'chart-extrema-label'),hl=esc(t.halo),ld=esc(t.ldr);
  var it=Array.isArray(ex)?layoutChartAnnotations(ex,b,Object.assign({},o,{fontSize:t.fs})):(ex.same&&o.showConstant===false?[]:layoutChartAnnotations([{kp:ex.latest?ex:{max:ex.max,min:ex.min,same:ex.same,count:ex.count||1,points:ex.points||[]}}],b,Object.assign({},o,{fontSize:t.fs})));
  if(!it.length)return '';
  var s=['<g class="chart-extrema-group" aria-hidden="true">'],i=0;
  for(;i<it.length;i++){
    var x=it[i],c=esc(x.color||t[x.kind]||t.same);
    if(x.leader)s.push('<line class="chart-extrema-leader" x1="'+x.leader.x1.toFixed(1)+'" y1="'+x.leader.y1.toFixed(1)+'" x2="'+x.leader.x2.toFixed(1)+'" y2="'+x.leader.y2.toFixed(1)+'" stroke="'+ld+'" stroke-width="1" stroke-dasharray="2 2"/>');
    if(r>0)s.push('<circle cx="'+x.pt.x.toFixed(1)+'" cy="'+x.pt.y.toFixed(1)+'" r="'+r+'" fill="'+c+'" stroke="'+hl+'" stroke-width="1.5"/>');
    s.push('<text class="'+cl+'" data-extremum="'+esc(x.kind)+'" x="'+x.tx.toFixed(1)+'" y="'+x.ty.toFixed(1)+'" text-anchor="'+x.anchor+'" font-size="'+t.fs+'" font-weight="600" fill="'+c+'" paint-order="stroke" stroke="'+hl+'" stroke-width="3" stroke-linejoin="round">'+esc(x.text)+'</text>');
  }
  s.push('</g>');return s.join('');
}
var chartJsExtremaPlugin={id:'chartJsExtrema',afterDatasetsDraw:function(ch,_a,po){
  if(!po||!po.enabled||!ch||!ch.ctx||!ch.chartArea||(ch.config&&ch.config.type!=='line'))return;
  var ds=(ch.data&&ch.data.datasets)||[],idx=po.multiSeries?ds.map(function(_,i){return i;}):[po.datasetIndex!=null?po.datasetIndex:0],sl=[],s=0;
  for(;s<idx.length;s++){
    var di=idx[s],d=ds[di],m=ch.getDatasetMeta?ch.getDatasetMeta(di):null;
    if(!d||!m||m.hidden||!Array.isArray(m.data)||!Array.isArray(d.data)||(d.type&&d.type!=='line'))continue;
    for(var p=[],i=0;i<d.data.length;i++){var el=m.data[i],rv=d.data[i];if(el&&rv!==null&&rv!==undefined&&rv!=='')p.push({x:el.x,y:el.y,value:+rv,index:i});}
    var kp=findKeyPoints(p,po);if(kp&&kp.count>1)sl.push({kp:kp,color:po.multiSeries?(d.borderColor||null):null,options:po});
  }
  if(!sl.length)return;
  var t=thm(po),it=layoutChartAnnotations(sl,ch.chartArea,Object.assign({},po,{fontSize:t.fs})),ctx=ch.ctx;
  ctx.save();ctx.font='600 '+t.fs+'px '+t.font;ctx.textBaseline='alphabetic';ctx.lineJoin='round';
  for(var k=0;k<it.length;k++){
    var x=it[k],c=x.color||t[x.kind]||t.same;
    if(x.leader){ctx.save();ctx.strokeStyle=t.ldr;ctx.lineWidth=1;ctx.setLineDash([2,2]);ctx.beginPath();ctx.moveTo(x.leader.x1,x.leader.y1);ctx.lineTo(x.leader.x2,x.leader.y2);ctx.stroke();ctx.restore();}
    ctx.fillStyle=c;ctx.beginPath();ctx.arc(x.pt.x,x.pt.y,3,0,Math.PI*2);ctx.fill();
    ctx.strokeStyle=t.halo;ctx.lineWidth=1.5;ctx.stroke();
    ctx.textAlign=x.anchor==='start'?'left':(x.anchor==='end'?'right':'center');
    ctx.lineWidth=3;ctx.strokeText(x.text,x.tx,x.ty);ctx.fillText(x.text,x.tx,x.ty);
  }
  ctx.restore();
}};
W.ChartAnnotations={findKeyPoints:findKeyPoints,findExtrema:findKeyPoints,layoutChartAnnotations:layoutChartAnnotations,renderSvgExtremaLabels:renderSvgExtremaLabels,chartJsExtremaPlugin:chartJsExtremaPlugin};
})(window);

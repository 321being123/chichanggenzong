(function(W,D){'use strict';
var act=null,wm=new Map(),cs=new Set(),pd=false,annLoading=false;
function hide(){if(act){act.h();act=null;}}
function place(tip,e){tip.style.position='fixed';tip.style.maxWidth=Math.max(160,W.innerWidth-24)+'px';var r=tip.getBoundingClientRect();tip.style.left=Math.max(8,Math.min(e.clientX+12,W.innerWidth-r.width-8))+'px';tip.style.top=Math.max(8,Math.min(e.clientY+16,W.innerHeight-r.height-8))+'px';}
function bind(t,tip,sh,ds){if(!t||!tip)return;var st=null;function cl(){if(ds)ds();else{tip.hidden=true;tip.style.display='none';}}function op(e){if(t.closest('.mv-dragging'))return;hide();tip.hidden=false;sh.call(t,e);place(tip,e);act={t:t,h:cl};}t.addEventListener('mousemove',op);t.addEventListener('mouseleave',function(){if(act&&act.t===t)hide();});t.addEventListener('pointerdown',function(e){if(e.pointerType!=='mouse')st={x:e.clientX,y:e.clientY};});t.addEventListener('pointerup',function(e){if(st&&Math.hypot(e.clientX-st.x,e.clientY-st.y)<10)op(e);st=null;});t.addEventListener('pointercancel',function(){st=null;hide();});}
function adapt(t,tip){if(!t||!tip||!t.onmousemove)return;var s=t.onmousemove,d=t.onmouseleave;t.onmousemove=null;t.onmouseleave=null;bind(t,tip,s,d);}
function width(r,d){var s=r&&r.clientWidth;return W.innerWidth<=760&&s>0?Math.max(240,s):d;}
function refresh(){if(pd)return;pd=true;W.requestAnimationFrame(function(){pd=false;hide();wm.forEach(function(it,r){if(!r.isConnected){wm.delete(r);if(ob)ob.unobserve(r);return;}if(!r.clientWidth)return;var k=r.clientWidth+':'+(W.innerWidth<=760);if(k!==it.k){var ins=Array.from(r.querySelectorAll('input[id],select[id],textarea[id]')).map(function(el){return{id:el.id,v:el.value,c:el.checked};}),f=r.contains(D.activeElement)?D.activeElement.id:null;it.k=k;it.f();ins.forEach(function(x){var el=D.getElementById(x.id);if(el&&r.contains(el)){el.value=x.v;el.checked=x.c;}});if(f){var nx=D.getElementById(f);if(nx)nx.focus({preventScroll:true});}}});});}
var ob=W.ResizeObserver?new ResizeObserver(refresh):null;
function watch(r,fn){if(!r)return;if(!wm.has(r)&&ob)ob.observe(r);wm.set(r,{k:r.clientWidth+':'+(W.innerWidth<=760),f:fn});}
function ensureAnn(){if(W.ChartAnnotations)return W.ChartAnnotations;if(!annLoading&&W.LazySections&&W.LazySections.ensureSection){annLoading=true;W.LazySections.ensureSection('chart-annotations').then(function(){annLoading=false;wm.forEach(function(it){try{it.f();}catch(_){}});cs.forEach(function(c){try{if(c&&!c._destroyed&&(!c.canvas||c.canvas.isConnected)){if(c.draw)c.draw();else if(c.update)c.update('none');}}catch(_){}});cs.clear();}).catch(function(){annLoading=false;});}return null;}
function findExtrema(pts,o){var a=ensureAnn();return a?a.findKeyPoints(pts,o):null;}
function layoutChartAnnotations(l,b,o){var a=ensureAnn();return a?a.layoutChartAnnotations(l,b,o):[];}
function renderSvgExtremaLabels(ex,b,o){var a=ensureAnn();return a?a.renderSvgExtremaLabels(ex,b,o):'';}
var chartJsExtremaPlugin={id:'chartJsExtrema',afterDatasetsDraw:function(ch,ar,po){var a=ensureAnn();if(a)a.chartJsExtremaPlugin.afterDatasetsDraw(ch,ar,po);else if(ch)cs.add(ch);}};
D.addEventListener('pointerdown',function(e){if(act&&!act.t.contains(e.target))hide();});
D.addEventListener('scroll',hide,true);W.addEventListener('resize',refresh);
W.ChartInteraction={bind:bind,adapt:adapt,place:place,width:width,watch:watch,hide:hide,findExtrema:findExtrema,findKeyPoints:findExtrema,layoutChartAnnotations:layoutChartAnnotations,renderSvgExtremaLabels:renderSvgExtremaLabels,chartJsExtremaPlugin:chartJsExtremaPlugin};
})(window,document);

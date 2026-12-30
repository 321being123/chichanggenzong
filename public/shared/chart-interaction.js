(function (window, document) {
  'use strict';
  var active = null, watched = new Map(), pending = false;
  function hide() { if (active) { active.hide(); active = null; } }
  function place(tip, event) {
    tip.style.position = 'fixed'; tip.style.maxWidth = Math.max(160, window.innerWidth - 24) + 'px';
    var rect = tip.getBoundingClientRect();
    tip.style.left = Math.max(8, Math.min(event.clientX + 12, window.innerWidth - rect.width - 8)) + 'px';
    tip.style.top = Math.max(8, Math.min(event.clientY + 16, window.innerHeight - rect.height - 8)) + 'px';
  }
  function bind(target, tip, show, dismiss) {
    if (!target || !tip) return;
    var start = null;
    function close() { if (dismiss) dismiss(); else { tip.hidden = true; tip.style.display = 'none'; } }
    function open(event) { if (target.closest('.mv-dragging')) return; hide(); tip.hidden = false; show.call(target, event); place(tip, event); active = { target: target, hide: close }; }
    target.addEventListener('mousemove', open);
    target.addEventListener('mouseleave', function () { if (active && active.target === target) hide(); });
    target.addEventListener('pointerdown', function (e) { if (e.pointerType !== 'mouse') start = { x: e.clientX, y: e.clientY }; });
    target.addEventListener('pointerup', function (e) {
      if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) < 10) open(e);
      start = null;
    });
    target.addEventListener('pointercancel', function () { start = null; hide(); });
  }
  function adapt(target, tip) {
    if (!target || !tip || !target.onmousemove) return;
    var show = target.onmousemove, dismiss = target.onmouseleave;
    target.onmousemove = null; target.onmouseleave = null; bind(target, tip, show, dismiss);
  }
  function width(root, desktop) {
    var size = root && root.clientWidth;
    return window.innerWidth <= 760 && size > 0 ? Math.max(240, size) : desktop;
  }
  function refresh() {
    if (pending) return; pending = true;
    window.requestAnimationFrame(function () {
      pending = false; hide();
      watched.forEach(function (item, root) {
        if (!root.isConnected) { watched.delete(root); if (observer) observer.unobserve(root); return; }
        if (!root.clientWidth) return;
        var key = root.clientWidth + ':' + (window.innerWidth <= 760);
        if (key !== item.key) {
          var inputs = Array.from(root.querySelectorAll('input[id],select[id],textarea[id]')).map(function (el) { return { id: el.id, value: el.value, checked: el.checked }; });
          var focused = root.contains(document.activeElement) ? document.activeElement.id : null;
          item.key = key; item.render();
          inputs.forEach(function (input) { var el = document.getElementById(input.id); if (el && root.contains(el)) { el.value = input.value; el.checked = input.checked; } });
          if (focused) { var next = document.getElementById(focused); if (next) next.focus({ preventScroll: true }); }
        }
      });
    });
  }
  var observer = window.ResizeObserver ? new ResizeObserver(refresh) : null;
  function watch(root, render) {
    if (!root) return;
    if (!watched.has(root) && observer) observer.observe(root);
    watched.set(root, { key: root.clientWidth + ':' + (window.innerWidth <= 760), render: render });
  }
  function escapeSvgText(text) {
    return String(text == null ? '' : text).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function approxLabelWidth(text, fontSize) {
    var s = String(text == null ? '' : text);
    var width = 0;
    for (var i = 0; i < s.length; i++) {
      width += s.charCodeAt(i) > 255 ? fontSize : fontSize * 0.6;
    }
    return width;
  }
  function findExtrema(points) {
    if (!Array.isArray(points) || !points.length) return null;
    var minPt = null, maxPt = null, count = 0;
    for (var i = 0; i < points.length; i++) {
      var p = points[i];
      if (!p) continue;
      var raw = p.value;
      if (raw === null || raw === undefined || raw === '') continue;
      var v = Number(raw);
      var px = Number(p.x), py = Number(p.y);
      if (!Number.isFinite(v) || !Number.isFinite(px) || !Number.isFinite(py)) continue;
      var norm = { x: px, y: py, value: v, index: p.index != null ? p.index : i, label: p.label || '' };
      count++;
      if (!maxPt || v > maxPt.value) maxPt = norm;
      if (!minPt || v < minPt.value) minPt = norm;
    }
    if (!count) return null;
    return { max: maxPt, min: minPt, same: maxPt.value === minPt.value || maxPt === minPt, count: count };
  }
  function formatExtremum(value, pt, opts) {
    if (opts && typeof opts.format === 'function') return String(opts.format(value, pt));
    var digits = opts && opts.digits != null ? opts.digits : 2;
    var suffix = (opts && opts.suffix) || '';
    return Number(value).toFixed(digits) + suffix;
  }
  function computeLabelBox(x, w, anchor) {
    if (anchor === 'start') return [x, x + w];
    if (anchor === 'end') return [x - w, x];
    return [x - w / 2, x + w / 2];
  }
  function placeLabelX(px, textW, bounds, edgePad) {
    var half = textW / 2;
    if (px - bounds.left < half + 6) return { tx: Math.max(bounds.left + edgePad, px), anchor: 'start' };
    if (bounds.right - px < half + 6) return { tx: Math.min(bounds.right - edgePad, px), anchor: 'end' };
    return { tx: px, anchor: 'middle' };
  }
  function placeLabelY(py, preferAbove, fontSize, bounds) {
    var topLimit = bounds.top + fontSize + 2;
    var bottomLimit = bounds.bottom - 4;
    if (preferAbove) {
      var upY = py - 8;
      if (upY >= topLimit) return upY;
      return Math.min(bottomLimit, Math.max(topLimit, py + fontSize + 5));
    }
    var downY = py + fontSize + 5;
    if (downY <= bottomLimit) return downY;
    return Math.max(topLimit, Math.min(bottomLimit, py - 8));
  }
  function resolveExtremumPositions(extrema, bounds, opts) {
    var fontSize = opts.fontSize != null ? opts.fontSize : 11;
    var edgePad = opts.edgePad != null ? opts.edgePad : 4;
    var prefixMax = opts.prefixMax != null ? opts.prefixMax : '高 ';
    var prefixMin = opts.prefixMin != null ? opts.prefixMin : '低 ';
    var topLimit = bounds.top + fontSize + 2;
    var bottomLimit = bounds.bottom - 4;
    if (extrema.same) {
      var sameText = (opts.prefixSame != null ? opts.prefixSame : '高/低 ') + formatExtremum(extrema.max.value, extrema.max, opts);
      var sw = approxLabelWidth(sameText, fontSize);
      var sx = placeLabelX(extrema.max.x, sw, bounds, edgePad);
      var sy = placeLabelY(extrema.max.y, true, fontSize, bounds);
      return [{ kind: 'same', pt: extrema.max, text: sameText, tx: sx.tx, ty: sy, anchor: sx.anchor, w: sw }];
    }
    var maxText = prefixMax + formatExtremum(extrema.max.value, extrema.max, opts);
    var minText = prefixMin + formatExtremum(extrema.min.value, extrema.min, opts);
    var maxW = approxLabelWidth(maxText, fontSize);
    var minW = approxLabelWidth(minText, fontSize);
    var maxX = placeLabelX(extrema.max.x, maxW, bounds, edgePad);
    var minX = placeLabelX(extrema.min.x, minW, bounds, edgePad);
    var maxY = placeLabelY(extrema.max.y, true, fontSize, bounds);
    var minY = placeLabelY(extrema.min.y, false, fontSize, bounds);
    var minGapY = fontSize + 3;
    var b1 = computeLabelBox(maxX.tx, maxW, maxX.anchor);
    var b2 = computeLabelBox(minX.tx, minW, minX.anchor);
    var overlapX = b1[0] < b2[1] + 4 && b2[0] < b1[1] + 4;
    if (overlapX && Math.abs(maxY - minY) < minGapY) {
      var mid = (maxY + minY) / 2;
      var nextMaxY = Math.max(topLimit, Math.min(bottomLimit - minGapY, mid - minGapY / 2));
      var nextMinY = Math.min(bottomLimit, nextMaxY + minGapY);
      if (Math.abs(nextMaxY - nextMinY) >= minGapY - 0.5) {
        maxY = nextMaxY;
        minY = nextMinY;
      } else {
        // 纵向空间极窄时改为左右避让
        maxX = { tx: Math.max(bounds.left + edgePad, bounds.left + edgePad), anchor: 'start' };
        minX = { tx: Math.min(bounds.right - edgePad, bounds.right - edgePad), anchor: 'end' };
      }
    }
    return [
      { kind: 'max', pt: extrema.max, text: maxText, tx: maxX.tx, ty: maxY, anchor: maxX.anchor, w: maxW },
      { kind: 'min', pt: extrema.min, text: minText, tx: minX.tx, ty: minY, anchor: minX.anchor, w: minW }
    ];
  }
  function renderSvgExtremaLabels(extrema, bounds, opts) {
    if (!extrema || !bounds) return '';
    opts = opts || {};
    if (extrema.same && opts.showConstant === false) return '';
    var th = window.SiteChartTheme ? window.SiteChartTheme.get() : null;
    var fontSize = opts.fontSize != null ? opts.fontSize : 11;
    var radius = opts.markerRadius != null ? opts.markerRadius : 3;
    var cls = opts.cls || 'chart-extrema-label';
    var colorMax = opts.colorMax || (th && th.up) || '#dc2626';
    var colorMin = opts.colorMin || (th && th.down) || '#15803d';
    var colorSame = opts.colorSame || (th && th.textSecondary) || '#475569';
    var halo = opts.halo || (th && th.bgSurface) || '#ffffff';
    var items = resolveExtremumPositions(extrema, bounds, opts);
    var out = ['<g class="chart-extrema-group" aria-hidden="true">'];
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      var col = it.kind === 'max' ? colorMax : (it.kind === 'min' ? colorMin : colorSame);
      if (radius > 0) {
        out.push('<circle cx="' + it.pt.x.toFixed(1) + '" cy="' + it.pt.y.toFixed(1) + '" r="' + radius + '" fill="' + escapeSvgText(col) + '" stroke="' + escapeSvgText(halo) + '" stroke-width="1.5"/>');
      }
      out.push('<text class="' + escapeSvgText(cls) + '" data-extremum="' + it.kind + '" x="' + it.tx.toFixed(1) + '" y="' + it.ty.toFixed(1) + '" text-anchor="' + it.anchor + '" font-size="' + fontSize + '" font-weight="600" fill="' + escapeSvgText(col) + '" paint-order="stroke" stroke="' + escapeSvgText(halo) + '" stroke-width="3" stroke-linejoin="round">' + escapeSvgText(it.text) + '</text>');
    }
    out.push('</g>');
    return out.join('');
  }
  var chartJsExtremaPlugin = {
    id: 'chartJsExtrema',
    afterDatasetsDraw: function (chart, _args, pluginOpts) {
      if (!pluginOpts || !pluginOpts.enabled || !chart || !chart.ctx || !chart.chartArea) return;
      if (chart.config && chart.config.type !== 'line') return;
      var dsIdx = pluginOpts.datasetIndex != null ? pluginOpts.datasetIndex : 0;
      var ds = chart.data && chart.data.datasets && chart.data.datasets[dsIdx];
      var meta = typeof chart.getDatasetMeta === 'function' ? chart.getDatasetMeta(dsIdx) : null;
      if (!ds || !meta || meta.hidden || !Array.isArray(meta.data) || !Array.isArray(ds.data)) return;
      var pts = [];
      for (var i = 0; i < ds.data.length; i++) {
        var el = meta.data[i];
        var raw = ds.data[i];
        if (!el || raw === null || raw === undefined || raw === '') continue;
        pts.push({ x: el.x, y: el.y, value: Number(raw), index: i });
      }
      var extrema = findExtrema(pts);
      if (!extrema || extrema.count < 2) return;
      var th = window.SiteChartTheme ? window.SiteChartTheme.get() : null;
      var fontSize = pluginOpts.fontSize != null ? pluginOpts.fontSize : 11;
      var colorMax = pluginOpts.colorMax || (th && th.up) || '#dc2626';
      var colorMin = pluginOpts.colorMin || (th && th.down) || '#15803d';
      var colorSame = pluginOpts.colorSame || (th && th.textSecondary) || '#475569';
      var halo = pluginOpts.halo || (th && th.bgSurface) || '#ffffff';
      var items = resolveExtremumPositions(extrema, chart.chartArea, pluginOpts);
      var ctx = chart.ctx;
      ctx.save();
      ctx.font = '600 ' + fontSize + 'px ' + ((th && th.fontSans) || 'sans-serif');
      ctx.textBaseline = 'alphabetic';
      ctx.lineJoin = 'round';
      ctx.lineWidth = 3;
      for (var k = 0; k < items.length; k++) {
        var it = items[k];
        var col = it.kind === 'max' ? colorMax : (it.kind === 'min' ? colorMin : colorSame);
        ctx.fillStyle = col;
        ctx.beginPath();
        ctx.arc(it.pt.x, it.pt.y, 3, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = halo;
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.textAlign = it.anchor === 'start' ? 'left' : (it.anchor === 'end' ? 'right' : 'center');
        ctx.strokeStyle = halo;
        ctx.lineWidth = 3;
        ctx.strokeText(it.text, it.tx, it.ty);
        ctx.fillStyle = col;
        ctx.fillText(it.text, it.tx, it.ty);
      }
      ctx.restore();
    }
  };
  document.addEventListener('pointerdown', function (e) { if (active && !active.target.contains(e.target)) hide(); });
  document.addEventListener('scroll', hide, true);
  window.addEventListener('resize', refresh);
  window.ChartInteraction = {
    bind: bind, adapt: adapt, place: place, width: width, watch: watch, hide: hide,
    findExtrema: findExtrema, renderSvgExtremaLabels: renderSvgExtremaLabels, chartJsExtremaPlugin: chartJsExtremaPlugin
  };
})(window, document);

// ============== U-15 内联样式/内联事件统一处理（2026-10-21） ==============
// data-style="..." → MutationObserver 自动经 CSSOM 赋值（CSP style-src-attr 可收紧）
// data-act="funcName" + data-arg / data-args / data-use-value / data-use-event / data-click-target
//   → document 级事件委托（CSP script-src-attr 可收紧）
window.UiActions = (function () {
  'use strict';

  // ---- data-style → CSSOM ----
  function applyStyleAttr(el) {
    var css = el.getAttribute('data-style');
    if (css != null) {
      el.style.cssText = css;      // CSSOM，不受 CSP style-src-attr 约束
      el.removeAttribute('data-style');
    }
  }
  function processNode(node) {
    if (!node || node.nodeType !== 1) return;
    if (node.hasAttribute && node.hasAttribute('data-style')) applyStyleAttr(node);
    if (node.querySelectorAll) {
      var els = node.querySelectorAll('[data-style]');
      for (var i = 0; i < els.length; i++) applyStyleAttr(els[i]);
    }
  }
  if (typeof MutationObserver !== 'undefined') {
    var mo = new MutationObserver(function (muts) {
      for (var i = 0; i < muts.length; i++) {
        var nodes = muts[i].addedNodes;
        for (var j = 0; j < nodes.length; j++) processNode(nodes[j]);
      }
    });
    if (document.documentElement) {
      mo.observe(document.documentElement, { childList: true, subtree: true });
      processNode(document.documentElement); // 初始已有节点
    } else {
      document.addEventListener('DOMContentLoaded', function () {
        mo.observe(document.documentElement, { childList: true, subtree: true });
        processNode(document.documentElement);
      });
    }
  }

  // ---- data-act 事件委托 ----
  function resolveFn(path) {
    var parts = String(path).split('.');
    var fn = window;
    for (var i = 0; i < parts.length; i++) {
      if (fn == null) return null;
      fn = fn[parts[i]];
    }
    return typeof fn === 'function' ? fn : null;
  }
  function eventMatchesElement(el, eventType) {
    var tag = (el.tagName || '').toUpperCase();
    if (tag === 'SELECT') return eventType === 'change';
    if (tag === 'TEXTAREA') return eventType === 'input' || eventType === 'change';
    if (tag === 'FORM') return eventType === 'submit';
    if (tag === 'INPUT') {
      var inputType = String(el.type || 'text').toLowerCase();
      if (inputType === 'file' || inputType === 'checkbox' || inputType === 'radio') {
        return eventType === 'change';
      }
      if (inputType === 'button' || inputType === 'submit' || inputType === 'reset') {
        return eventType === 'click';
      }
      return eventType === 'input' || eventType === 'change';
    }
    return eventType === 'click';
  }
  function handleAction(e) {
    var t = e.target;
    if (!t || !t.closest) return;
    var el = t.closest('[data-act]');
    if (!el) return;
    if (!eventMatchesElement(el, e.type)) return;
    var act = el.getAttribute('data-act');
    if (!act) return;
    // 隐藏控件代理点击（file input 等）
    if (act === '__click') {
      var target = document.getElementById(el.getAttribute('data-target') || '');
      if (target) target.click();
      return;
    }
    // 阻止向父级行/卡片委托冒泡（如表格行内独立外链，替代非法 data-act="event.stopPropagation"）
    if (act === '__stop') {
      e.stopPropagation();
      return;
    }
    var fn = resolveFn(act);
    if (!fn) {
      if (typeof window.__onUnresolvedUiAction === 'function') {
        try { window.__onUnresolvedUiAction(act, el, e); } catch (_) {}
      }
      return;
    }
    if (el.hasAttribute('data-prevent')) e.preventDefault();
    // 始终以触发元素为 this（与原生内联事件语义一致）
    if (el.hasAttribute('data-use-value')) fn.call(el, el.value);
    else if (el.hasAttribute('data-use-event')) fn.call(el, e);
    else if (el.hasAttribute('data-args')) fn.apply(el, JSON.parse(el.getAttribute('data-args')));
    else if (el.hasAttribute('data-arg')) {
      var raw = el.getAttribute('data-arg');
      var val;
      try { val = JSON.parse(raw); } catch (err) { val = raw; } // true/123 还原类型，普通串原样
      fn.call(el, val);
    } else {
      var args = [];
      for (var i = 1; ; i++) {
        var v = el.getAttribute('data-arg' + i);
        if (v == null) break;
        if (v === '__THIS__') { args.push(el); continue; } // 原内联 this 参数
        try { args.push(JSON.parse(v)); } catch (err) { args.push(v); }
      }
      if (args.length) fn.apply(el, args);
      else fn.call(el, e);
    }
  }
  ['click', 'change', 'input', 'submit'].forEach(function (ev) {
    document.addEventListener(ev, handleAction, true);
  });

  // ---- 日期输入框：点击整框唤起选择器（2026-10-25 全站统一交互） ----
  // 原生 input[type=date/month/datetime-local] 只有点日历图标才展开选择器，点文字区域只进分段编辑；
  // 这里统一为点框内任意位置都唤起原生选择器（键盘输入不受影响）。不支持 showPicker 的浏览器保持原生行为。
  // 鼠标按下时一并阻止原生聚焦，否则框内会出现“年”字被选中的蓝色分段高亮（2026-10-25 反馈）；
  // 触屏设备交回原生：移动浏览器点击日期框本就直开选择器，不拦截可避免影响原生滚轮/日历。
  var DATE_PICKER_SELECTOR = 'input[type="date"], input[type="month"], input[type="datetime-local"]';
  var lastPointerType = null;

  function dateInputFrom(target) {
    if (!target || !target.closest || typeof HTMLInputElement === 'undefined') return null;
    if (typeof HTMLInputElement.prototype.showPicker !== 'function') return null;
    var input = target.closest(DATE_PICKER_SELECTOR);
    if (!input || input.disabled || input.readOnly || input.hidden) return null;
    return input;
  }

  document.addEventListener('pointerdown', function (e) {
    lastPointerType = e.pointerType || null;
  }, true);

  document.addEventListener('mousedown', function (e) {
    if (lastPointerType !== 'mouse') return; // 触屏或无法判定指针类型时交给原生
    if (dateInputFrom(e.target)) e.preventDefault();
  }, true);

  document.addEventListener('click', function (e) {
    var input = dateInputFrom(e.target);
    if (!input) return;
    try {
      input.showPicker();
    } catch (err) {
      // 选择器已在显示、或浏览器拒绝重复唤起时忽略，保持原生表现
    }
  });

  return { applyStyleAttr: applyStyleAttr, processNode: processNode };
})();

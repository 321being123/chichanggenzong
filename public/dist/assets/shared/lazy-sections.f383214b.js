// ============== U-5 & 2026-12-28 Item 07 栏目脚本与样式按需懒加载 ==============
// 1. 脚本声明：<script type="text/lazy" data-lazy-section="栏目名..." src="...">
// 2. 样式声明：<link rel="lazy-stylesheet" data-lazy-section="栏目名..." href="...">
//    （浏览器对未知 rel 不主动下载，build-frontend 与 versionedStaticPages 自动哈希改写）
// 3. 特性：支持依赖图（sectionDeps）、绝对地址去重、样式与脚本并行下载、脚本按文档顺序执行、
//    先装齐样式再显示子页、失败仅重试缺项、全局符号提供者/消费者清单登记。
window.LazySections = (function () {
  var injectedScripts = {};
  var injectedStyles = {};
  var sections = {};
  var sectionDeps = {};
  var symbolRegistry = {};
  var RETRY_DELAYS = [400, 1500];

  function absolute(url) {
    try { return new URL(url, document.baseURI).href; } catch (_) { return url; }
  }

  function withRetryParam(url, attempt) {
    if (attempt === 0) return url;
    return url + (url.indexOf('?') >= 0 ? '&' : '?') + 'retry=' + attempt;
  }

  function loadScript(src, attempt, integrity, crossOrigin) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = withRetryParam(src, attempt);
      s.async = false; // 动态脚本默认乱序，置 false 保证按文档依赖顺序执行
      if (integrity && attempt === 0) s.integrity = integrity;
      if (crossOrigin) s.crossOrigin = crossOrigin;
      s.onload = function () { resolve(); };
      s.onerror = function () {
        if (s.parentNode) s.parentNode.removeChild(s);
        if (attempt < RETRY_DELAYS.length) {
          setTimeout(function () {
            loadScript(src, attempt + 1, integrity, crossOrigin).then(resolve, reject);
          }, RETRY_DELAYS[attempt]);
          return;
        }
        reject(new Error('脚本加载失败: ' + src));
      };
      document.head.appendChild(s);
    });
  }

  function loadStyle(href, attempt, anchor) {
    return new Promise(function (resolve, reject) {
      var link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = withRetryParam(href, attempt);
      link.onload = function () { resolve(); };
      link.onerror = function () {
        if (link.parentNode) link.parentNode.removeChild(link);
        if (attempt < RETRY_DELAYS.length) {
          setTimeout(function () {
            loadStyle(href, attempt + 1, anchor).then(resolve, reject);
          }, RETRY_DELAYS[attempt]);
          return;
        }
        reject(new Error('样式加载失败: ' + href));
      };
      if (anchor && anchor.parentNode && typeof anchor.parentNode.insertBefore === 'function') {
        anchor.parentNode.insertBefore(link, anchor);
      } else {
        document.head.appendChild(link);
      }
    });
  }

  function injectScript(tag) {
    var declared = tag.getAttribute('src');
    if (!declared) return Promise.resolve();
    var src = absolute(declared);
    if (injectedScripts[src]) return injectedScripts[src];
    var integrity = tag.getAttribute('integrity') || '';
    var crossOrigin = tag.getAttribute('crossorigin') || '';
    injectedScripts[src] = loadScript(src, 0, integrity, crossOrigin).catch(function (error) {
      delete injectedScripts[src];
      throw error;
    });
    return injectedScripts[src];
  }

  function injectStyle(tag) {
    var declared = tag.getAttribute('href') || tag.getAttribute('data-href');
    if (!declared) return Promise.resolve();
    var href = absolute(declared);
    if (injectedStyles[href]) return injectedStyles[href];
    injectedStyles[href] = loadStyle(href, 0, tag).catch(function (error) {
      delete injectedStyles[href];
      throw error;
    });
    return injectedStyles[href];
  }

  function scriptSelector(name) {
    return 'script[data-lazy-section~="' + name + '"]';
  }

  function styleSelector(name) {
    return 'link[rel="lazy-stylesheet"][data-lazy-section~="' + name + '"]';
  }

  function hasSection(name) {
    return Boolean(document.querySelector(scriptSelector(name)) || document.querySelector(styleSelector(name)));
  }

  function registerDeps(name, deps) {
    if (!name || !Array.isArray(deps)) return;
    sectionDeps[name] = deps.slice();
  }

  function registerSymbols(name, providers, consumers) {
    if (!name) return;
    symbolRegistry[name] = {
      providers: Array.isArray(providers) ? providers.slice() : [],
      consumers: Array.isArray(consumers) ? consumers.slice() : [],
    };
  }

  function getSymbolRegistry() {
    return Object.assign({}, symbolRegistry);
  }

  function resolveDependencyOrder(name, visited, order) {
    if (!name || visited[name]) return;
    visited[name] = true;
    var deps = sectionDeps[name] || [];
    for (var i = 0; i < deps.length; i++) {
      resolveDependencyOrder(deps[i], visited, order);
    }
    order.push(name);
  }

  function ensureSingleSection(name) {
    if (!name) return Promise.resolve();
    if (sections[name]) return sections[name];
    var styleTags = document.querySelectorAll(styleSelector(name));
    var scriptTags = document.querySelectorAll(scriptSelector(name));
    if (!styleTags.length && !scriptTags.length) return Promise.resolve();
    var jobs = [];
    styleTags.forEach(function (tag) { jobs.push(injectStyle(tag)); });
    scriptTags.forEach(function (tag) { jobs.push(injectScript(tag)); });
    sections[name] = Promise.all(jobs).then(function () { return true; });
    sections[name].catch(function () { delete sections[name]; });
    return sections[name];
  }

  function ensureSection(name) {
    if (!name) return Promise.resolve();
    var order = [];
    resolveDependencyOrder(name, {}, order);
    if (order.length <= 1) return ensureSingleSection(name);
    var depJobs = order.slice(0, -1).map(function (dep) { return ensureSingleSection(dep); });
    return Promise.all(depJobs).then(function () {
      return ensureSingleSection(name);
    });
  }

  // 内置模块依赖图（确保按需加载时样式、图表库、阅读器与依赖模块一次性解析）
  registerDeps('holdings', ['charts']);
  registerDeps('market-volatility', ['charts']);
  registerDeps('stock-analysis', ['charts', 'knowledge-reader']);
  registerDeps('bond-safety', ['charts']);
  registerDeps('knowledge', ['knowledge-reader']);
  registerDeps('courses', ['knowledge-reader']);

  return {
    ensureSection: ensureSection,
    hasSection: hasSection,
    registerDeps: registerDeps,
    registerSymbols: registerSymbols,
    getSymbolRegistry: getSymbolRegistry,
  };
})();

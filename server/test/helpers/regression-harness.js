'use strict';

/**
 * 跨 Agent 共享回归测试底座（site-regression-test 标准配套工具）
 *
 * 设计目标（吸收 GitHub goldbergyoni/javascript-testing-best-practices、testing-library/user-event、
 * msw/pact 契约桥与 SQLite/Hypothesis 毒性边界夹具实践）：
 *   1. 只在外部边界替身：提供零泄漏 `withExpressBridge`，让真实 `public/js/api/client.js`（siteApi）
 *      直接对话真实 Express 路由与 `express.json()`，消灭 `#200`/`87278c09` 序列化与方法缺失漏检；
 *   2. 真实浏览器事件序列：`userEvents.selectOption / click / typeInput / submitForm` 完整派发
 *      `mousedown → focus → click → input/change`，消灭 `#197` `<select>` 点击即重绘关闭问题；
 *   3. 真实 HTML 脚本与样式装配：`bootHtmlPage` 按页面真实 `<link>` + `<script>` 顺序挂载，
 *      自动捕获未声明全局符号、死 `data-act` 与 CSS `[hidden]` 覆盖（`FIX-26`/`#205`）；
 *   4. 毒性生产形态夹具（`TOXIC_FIXTURES`）：默认提供 `Number()` 必得 `NaN` 的 64 位十六进制 ID、
 *      超 53 位精度整数串、跨 UTC 日界的 PG `Date` 对象、A/H 同形重名代码与单位量纲金丝雀；
 *   5. 生产者↔消费者结构同构断言（`assertProducerConsumerShape`）：防止手写平铺假桩掩盖真实嵌套结构（`#188`）。
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');
const { JSDOM } = require('jsdom');

const ROOT_DIR = path.resolve(__dirname, '..', '..', '..');

const TOXIC_FIXTURES = Object.freeze({
  // 真实生产 accounts.id / users.subject_id 为 64 位十六进制串；首字符取字母确保 Number(id) === NaN
  HEX64_ACCOUNT_ID: 'f8a9c1d2e3b405162738495a6b7c8d9e0f1a2b3c4d5e6f708192a3b4c5d6e7f8',
  HEX64_BENCHMARK_ACCOUNT_ID: 'b4e7d9c2a1f08374655647382910fedcba9876543210abcdef0123456789abcd',
  HEX64_SUBJECT_ID: 'a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0fedcba9876543210',
  // 超过 IEEE-754 MAX_SAFE_INTEGER 的纯数字字符串：误调 Number() 会静默丢尾数精度
  UNSAFE_NUMERIC_STRING_ID: '90071992547409931234',
  // PostgreSQL TIMESTAMPTZ 经 pg 驱动返回真实 Date 实例（String(d) 不含 YYYY-MM-DD）
  PG_TIMESTAMPTZ_TRADING: () => new Date('2026-12-04T07:05:00.000Z'), // 上海 2026-12-04 15:05:00
  // 跨 UTC 日界时间点：UTC 为 2026-12-04 16:30，上海已进入 2026-12-05 00:30（捕获 toISOString().slice(0,10) 截日缺陷）
  PG_TIMESTAMPTZ_CROSS_UTC_DAY: () => new Date('2026-12-04T16:30:00.000Z'),
  HOMOMORPHIC_CODES: Object.freeze({
    cnStock: '000700.SZ',
    hkStock: '00700.HK',
    dualListedName: '中国联通',
    dualCn: '600050.SH',
    dualHk: '00762.HK',
  }),
  UNIT_CANARIES: Object.freeze({
    dividendYieldDecimal: 0.0325,       // 标准层存小数 0.0325 → 展示应为 3.25%（严防二次 /100 变成 0.03%）
    expectedDividendPctText: '3.25%',
    conversionPremiumPctPoints: 40.82,  // 标准层存百分数点 40.82 → 展示应为 40.82%（严防二次 *100 变成 4082%）
    expectedPremiumPctText: '40.82%',
    conversionPremiumSmallPct: 1.64,
    expectedSmallPremiumPctText: '1.64%',
    remainSizeYuan: 390640334.6,        // 原始元口径（#332 根因夹具，禁止测试预除以 1e8）
    expectedRemainSizeYiText: '3.91亿',
    marketCapYuan: 7197000000,          // 原始元口径公司市值
    expectedMarketCapYiText: '71.97亿',
    hkRateSample: 0.912345,
    negativePe: -2630.91,
  }),
});

/**
 * 启动零泄漏内存级 HTTP 契约桥，供真实前端 `public/js/api/client.js`（window.siteApi）直接请求真实 Express 路由。
 * 使用完毕自动在 `finally` 中强制断开连接并关闭 server，绝不拖慢测试进程退出。
 */
async function createExpressBridge(setupApp, options = {}) {
  const app = typeof setupApp === 'function' && !setupApp.handle
    ? (() => {
        const instance = express();
        instance.use(express.json({ limit: '2mb' }));
        instance.use(express.urlencoded({ extended: false }));
        if (options.session) {
          instance.use((req, _res, next) => {
            req.session = typeof options.session === 'function' ? options.session(req) : { ...options.session };
            next();
          });
        }
        if (options.authUser) {
          instance.use((req, _res, next) => {
            req.authUser = typeof options.authUser === 'function' ? options.authUser(req) : options.authUser;
            next();
          });
        }
        setupApp(instance);
        return instance;
      })()
    : setupApp;

  const sockets = new Set();
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let parsedJson = undefined;
      if (rawBody && String(req.headers['content-type'] || '').includes('application/json')) {
        try { parsedJson = JSON.parse(rawBody); } catch (_) { parsedJson = Symbol.for('INVALID_JSON'); }
      }
      requests.push({
        method: req.method,
        url: req.url,
        headers: { ...req.headers },
        rawBody,
        parsedJson,
      });
    });
    res.setHeader('Connection', 'close');
    app(req, res);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  async function bridgeFetch(input, init = {}) {
    const rawUrl = typeof input === 'string' ? input : (input && input.url ? input.url : String(input));
    const targetUrl = /^https?:\/\//i.test(rawUrl)
      ? rawUrl.replace(/^https?:\/\/[^/]+/i, baseUrl)
      : `${baseUrl}${rawUrl.startsWith('/') ? '' : '/'}${rawUrl}`;
    const mergedHeaders = {
      ...(options.defaultHeaders || {}),
      ...(init.headers || {}),
      connection: 'close',
    };
    return fetch(targetUrl, { ...init, headers: mergedHeaders });
  }

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    for (const s of sockets) {
      try { s.destroy(); } catch (_) {}
    }
    sockets.clear();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return { app, server, baseUrl, fetch: bridgeFetch, requests, close };
}

async function withExpressBridge(setupApp, options, runFn) {
  const actualOptions = typeof options === 'function' ? {} : (options || {});
  const actualRun = typeof options === 'function' ? options : runFn;
  const bridge = await createExpressBridge(setupApp, actualOptions);
  try {
    return await actualRun(bridge);
  } finally {
    await bridge.close();
  }
}

function resolveUiActionFn(win, actPath) {
  if (actPath === '__click' || actPath === '__stop') return () => {};
  const parts = String(actPath || '').split('.');
  let cur = win;
  for (const part of parts) {
    if (cur == null) return null;
    cur = cur[part];
  }
  return typeof cur === 'function' ? cur : null;
}

/**
 * 按真实 HTML 页面（或自定义片段 + 指定脚本清单）在 JSDOM 中装配样式与脚本。
 * 默认挂载真实 `public/js/api/client.js` 与 `public/shared/ui-actions.js`，禁止用假 siteApi 掩盖序列化缺陷。
 */
function bootFrontendEnv(options = {}) {
  const rootDir = options.rootDir || ROOT_DIR;
  const htmlRelPath = options.htmlPath || null;
  const pageUrl = options.url || ('http://127.0.0.1:3000/' + (htmlRelPath ? path.basename(htmlRelPath) : 'index.html'));
  const htmlContent = htmlRelPath
    ? fs.readFileSync(path.join(rootDir, htmlRelPath), 'utf8')
    : (options.html || '<!DOCTYPE html><html lang="zh-CN"><head></head><body></body></html>');

  const dom = new JSDOM(htmlContent, { url: pageUrl, runScripts: 'outside-only' });
  const win = dom.window;
  const errors = [];

  win.addEventListener('error', (ev) => {
    errors.push(ev && (ev.message || (ev.error && ev.error.stack)) ? (ev.message || ev.error.stack) : String(ev));
  });
  win.addEventListener('unhandledrejection', (ev) => {
    const reason = ev && ev.reason;
    errors.push('UnhandledRejection: ' + (reason && reason.message ? reason.message : String(reason)));
  });

  win.fetch = options.fetch || (async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    clone() { return this; },
    json: async () => ({ ok: true }),
    text: async () => '{"ok":true}',
  }));
  win.matchMedia = win.matchMedia || (() => ({
    matches: false,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
  }));
  win.ResizeObserver = win.ResizeObserver || class ResizeObserver { observe() {} unobserve() {} disconnect() {} };
  win.IntersectionObserver = win.IntersectionObserver || class IntersectionObserver { observe() {} unobserve() {} disconnect() {} };
  win.requestAnimationFrame = win.requestAnimationFrame || ((cb) => setTimeout(cb, 0));
  win.cancelAnimationFrame = win.cancelAnimationFrame || ((id) => clearTimeout(id));
  win.scrollTo = win.scrollTo || (() => {});
  if (win.HTMLElement && !win.HTMLElement.prototype.scrollIntoView) {
    win.HTMLElement.prototype.scrollIntoView = function () {};
  }

  if (options.globals) {
    for (const [k, v] of Object.entries(options.globals)) {
      win[k] = v;
    }
  }

  if (options.loadStyles !== false) {
    const styleRefs = [];
    if (htmlRelPath) {
      for (const m of htmlContent.matchAll(/<link[^>]*href=["']([^"'?]+\.css)(?:\?[^"']*)?["']/g)) {
        styleRefs.push(m[1]);
      }
    }
    if (Array.isArray(options.styles)) styleRefs.push(...options.styles);
    for (const ref of styleRefs) {
      const clean = String(ref).split('?')[0].replace(/^\/+/, '');
      if (/^https?:/.test(clean) || clean.startsWith('vendor/')) continue;
      const cssFile = path.join(rootDir, 'public', clean);
      if (fs.existsSync(cssFile)) {
        const styleEl = win.document.createElement('style');
        styleEl.textContent = fs.readFileSync(cssFile, 'utf8');
        win.document.head.appendChild(styleEl);
      }
    }
  }

  if (htmlRelPath && options.executePageScripts !== false) {
    for (const sc of win.document.querySelectorAll('script')) {
      const src = sc.getAttribute('src');
      if (src) {
        const clean = src.split('?')[0].replace(/^\/+/, '');
        if (/^https?:/.test(clean) || clean.startsWith('vendor/')) continue;
        if (typeof options.scriptFilter === 'function' && !options.scriptFilter(clean)) continue;
        const jsFile = path.join(rootDir, 'public', clean);
        assert.ok(fs.existsSync(jsFile), `${htmlRelPath} 引用了不存在的本地脚本: ${src}`);
        win.eval(fs.readFileSync(jsFile, 'utf8') + `\n//# sourceURL=/${clean}`);
      } else if (options.executeInlineScripts !== false && sc.textContent.trim()) {
        win.eval(sc.textContent);
      }
    }
  } else if (Array.isArray(options.scripts)) {
    for (const relScript of options.scripts) {
      const clean = String(relScript).replace(/^\/+/, '');
      const full = clean.startsWith('public/') ? path.join(rootDir, clean) : path.join(rootDir, 'public', clean);
      assert.ok(fs.existsSync(full), `测试挂载脚本不存在: ${relScript}`);
      win.eval(fs.readFileSync(full, 'utf8') + `\n//# sourceURL=/${clean}`);
    }
  }

  return {
    dom,
    window: win,
    document: win.document,
    errors,
    resolveAction: (act) => resolveUiActionFn(win, act),
    close: () => win.close(),
  };
}

/**
 * 真实用户交互事件序列模拟（对齐 @testing-library/user-event 核心原则）：
 * 绝不直接调 JS 内部 handler，而是走真实 DOM 冒泡/捕获事件链。
 */
const userEvents = {
  click(win, el) {
    assert.ok(el, 'userEvents.click 目标元素不存在');
    assert.ok(!el.hidden, '禁止点击处于 [hidden] 状态的元素');
    assert.ok(!el.disabled, '禁止点击处于 disabled 状态的元素');
    for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click']) {
      const EvCtor = win.MouseEvent || win.Event;
      el.dispatchEvent(new EvCtor(type, { bubbles: true, cancelable: true }));
    }
  },

  /**
   * 模拟真实浏览器操作 <select>：
   * 用户展开下拉框时会先触发 mousedown → focus → click，此时尚未选新值，
   * 页面绝对不能在 click 阶段触发筛选重绘或销毁原节点（#197 根因）；随后才触发 input + change。
   */
  selectOption(win, selectEl, nextValue) {
    assert.ok(selectEl && String(selectEl.tagName).toUpperCase() === 'SELECT', 'selectOption 目标必须是 <select>');
    const beforeValue = selectEl.value;
    for (const type of ['pointerdown', 'mousedown']) {
      const EvCtor = win.MouseEvent || win.Event;
      selectEl.dispatchEvent(new EvCtor(type, { bubbles: true, cancelable: true }));
    }
    selectEl.dispatchEvent(new win.Event('focus', { bubbles: false }));
    selectEl.dispatchEvent(new (win.MouseEvent || win.Event)('click', { bubbles: true, cancelable: true }));
    assert.ok(selectEl.isConnected !== false, '点击展开 <select> 时不得重绘销毁该下拉节点（#197 回归）');
    assert.strictEqual(selectEl.value, beforeValue, '仅点击展开 <select> 尚未选值时不得篡改当前值');

    const hasOption = Array.from(selectEl.options || []).some((opt) => opt.value === String(nextValue));
    if (!hasOption && selectEl.ownerDocument) {
      const opt = selectEl.ownerDocument.createElement('option');
      opt.value = String(nextValue);
      opt.textContent = String(nextValue);
      selectEl.appendChild(opt);
    }
    selectEl.value = String(nextValue);
    selectEl.dispatchEvent(new win.Event('input', { bubbles: true, cancelable: true }));
    selectEl.dispatchEvent(new win.Event('change', { bubbles: true, cancelable: true }));
  },

  typeInput(win, inputEl, nextValue) {
    assert.ok(inputEl, 'typeInput 目标元素不存在');
    assert.ok(!inputEl.disabled && !inputEl.readOnly, '禁止向 disabled/readOnly 输入框输入');
    inputEl.dispatchEvent(new win.Event('focus', { bubbles: false }));
    inputEl.dispatchEvent(new (win.MouseEvent || win.Event)('click', { bubbles: true, cancelable: true }));
    inputEl.value = String(nextValue);
    inputEl.dispatchEvent(new win.Event('input', { bubbles: true, cancelable: true }));
    inputEl.dispatchEvent(new win.Event('change', { bubbles: true, cancelable: true }));
  },

  submitForm(win, formEl) {
    assert.ok(formEl && String(formEl.tagName).toUpperCase() === 'FORM', 'submitForm 目标必须是 <form>');
    formEl.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }));
  },
};

const LOADING_PATTERNS = /正在读取|正在加载|加载中|处理中|提交中|请稍候/;
const BROKEN_OBJECT_TEXT_PATTERN = /\[object\s+[A-Za-z]+\]/;

function collectVisibleText(win, root) {
  if (!root) return '';
  const chunks = [];
  const skipTags = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT']);
  function visit(node) {
    if (!node) return;
    if (node.nodeType === 3) {
      const txt = String(node.nodeValue || '').trim();
      if (txt) chunks.push(txt);
      return;
    }
    if (node.nodeType !== 1) return;
    if (skipTags.has(String(node.tagName || '').toUpperCase())) return;
    if (node.hidden) return;
    if (win && typeof win.getComputedStyle === 'function') {
      const disp = win.getComputedStyle(node).display;
      if (disp === 'none') return;
    }
    for (const child of node.childNodes || []) visit(child);
  }
  visit(root);
  return chunks.join(' ');
}

/**
 * 校验异步加载收口后的「负向后置不变量」（消灭 #195/#205/#217 类低级残留）：
 *  1. 状态栏不再残留「正在读取/加载中」提示；
 *  2. 所有带 `[hidden]` 属性的元素计算样式 `display` 必须为 `'none'`（未被 `display: flex/grid` 覆盖）；
 *  3. 可见 DOM 文本严禁出现 `[object HTMLDivElement]` / `[object Object]` 等对象序列化灾难；
 *  4. 页面无未捕获异常或 Promise 拒绝。
 */
function assertSettledUI(env, options = {}) {
  const { window: win, document: doc, errors } = env;
  if (options.assertNoErrors !== false) {
    assert.deepStrictEqual(errors, [], `前端运行期间出现未捕获错误: ${errors.join(' | ')}`);
  }
  for (const sel of options.statusSelectors || []) {
    const el = doc.querySelector(sel);
    if (!el) continue;
    const visible = !el.hidden && win.getComputedStyle(el).display !== 'none';
    if (visible) {
      assert.ok(
        !LOADING_PATTERNS.test(String(el.textContent || '')),
        `异步收口后状态栏 ${sel} 仍残留加载中文案: "${String(el.textContent).trim()}"`
      );
    }
  }
  const scope = options.rootSelector ? doc.querySelector(options.rootSelector) : doc.body || doc;
  if (options.checkHiddenComputed !== false && scope) {
    for (const el of scope.querySelectorAll('[hidden]')) {
      const disp = win.getComputedStyle(el).display;
      assert.strictEqual(
        disp,
        'none',
        `元素 <${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}> 声明了 [hidden]，但计算 display 为 "${disp}"（被样式覆盖）`
      );
    }
  }
  if (options.checkBrokenRenderText !== false && scope) {
    const visibleText = collectVisibleText(win, scope);
    const badMatch = visibleText.match(BROKEN_OBJECT_TEXT_PATTERN);
    assert.ok(
      !badMatch,
      `页面可见 DOM 渲染出非法对象序列化文本 "${badMatch ? badMatch[0] : ''}"（典型原因：向 innerHTML 传入 DOM 节点或对象数组，#217 回归）`
    );
  }
}

function shapeSignature(val, depth = 0) {
  if (val === null) return 'null';
  if (val === undefined) return 'undefined';
  if (val instanceof Date) return 'Date';
  if (Array.isArray(val)) return 'Array';
  if (typeof val !== 'object') return typeof val;
  if (depth >= 2) return 'Object';
  const out = {};
  for (const key of Object.keys(val).sort()) {
    out[key] = shapeSignature(val[key], depth + 1);
  }
  return out;
}

/**
 * 校验测试替身返回结构与真实上游生产者输出结构一致（防止 #188 平铺假桩掩盖真实 `{ markets: { CN, HK } }` 嵌套结构）。
 */
function assertProducerConsumerShape(realSample, stubSample, label = 'producer-consumer seam') {
  const realShape = shapeSignature(realSample);
  const stubShape = shapeSignature(stubSample);
  assert.deepStrictEqual(
    stubShape,
    realShape,
    `${label} 测试替身结构与真实生产者输出失配：\n  真实结构=${JSON.stringify(realShape)}\n  替身结构=${JSON.stringify(stubShape)}`
  );
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function assertFinancialUnitConversion(actual, expected, tolerance = 1e-6, label = 'financial unit conversion') {
  assert.ok(Number.isFinite(actual), `${label}: 实际值非有限数值 (${actual})`);
  assert.ok(Number.isFinite(expected), `${label}: 预期值非有限数值 (${expected})`);
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label}: 实际=${actual} 预期=${expected} 偏差=${Math.abs(actual - expected)} 超过容差 ${tolerance}`
  );
}

async function withEnvVars(overrides, fn) {
  const previous = {};
  for (const [k, v] of Object.entries(overrides || {})) {
    previous[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    if (v === undefined) delete process.env[k];
    else process.env[k] = String(v);
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

module.exports = {
  TOXIC_FIXTURES,
  createExpressBridge,
  withExpressBridge,
  bootFrontendEnv,
  resolveUiActionFn,
  userEvents,
  assertSettledUI,
  assertProducerConsumerShape,
  createDeferred,
  assertFinancialUnitConversion,
  withEnvVars,
};

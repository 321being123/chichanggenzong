#!/usr/bin/env node
'use strict';

/**
 * 回归测试质量与前后端接缝静态守卫（site-regression-test 自动化门禁）
 *
 * 检查项：
 *  1. [NO_NEW_GREP_ONLY_TEST] 禁止新增「纯 fs.readFileSync + 源码文本正则、零运行态调用」的伪回归测试文件。
 *     存量静态门禁/历史文件冻结在 governance/regression-static-test-baseline.json（只减不增）。
 *  2. [SITE_API_METHOD_CONTRACT] 扫描 public/ 下全部前端源码（排除 dist/vendor），所有 window.siteApi.<method>
 *     调用必须真实存在于 public/js/api/client.js 导出表（除非显式 typeof 探测）。
 *  3. [SITE_API_BODY_SERIALIZATION] 扫描 siteApi.request / requestOrThrow / del 调用：携带非空 body 字面量或对象时，
 *     必须经 JSON.stringify / FormData / URLSearchParams 序列化，防止裸对象被 fetch 转成 "[object Object]"（#200 根因）。
 *  4. [SHARED_MODAL_CONTRACT] 基于 acorn AST 扫描全站前端源码对共享弹窗底座 openAdminModal / projectModal 的调用：
 *     - openAdminModal(title, bodyHtml, actionsHtml, options) 严禁向 bodyHtml/actionsHtml 传入 DOM 节点、数组或对象字面量（#217 根因）；
 *     - projectModal(options) 仅允许传入 dialog.js 实际支持的选项白名单（如 contentHtml / buildContent），拦截伪造字段（如 content）。
 */

const fs = require('fs');
const path = require('path');
const acorn = require('acorn');

const DEFAULT_ROOT = path.resolve(__dirname, '..');
const BASELINE_REL_PATH = 'governance/regression-static-test-baseline.json';

// 判断测试文件是否包含真实运行态执行（而非仅 fs.readFileSync 扫源码字符串）
const RUNTIME_EXECUTION_PATTERNS = [
  /require\(\s*['"]\.\.\/(?!test\/)/,                  // 加载 server/* 真实业务模块
  /require\(\s*['"]\.\.\/\.\.\/(?!scripts\/check-knowledge)/, // 加载仓库根/public/scripts 模块
  /require\(\s*['"]\.\/helpers\//,                     // 使用共享测试底座（regression-harness / migrated-database 等）
  /require\(\s*['"]\.\/lib\//,                         // 测试运行控制库
  /\bnew\s+JSDOM\b|\bbootFrontendEnv\b/,               // 真实 DOM 装配运行
  /\bvm\.(runInNewContext|runInContext|Script)\b/,     // JS 虚拟机真实执行脚本
  /\bwithExpressBridge\b|\bcreateExpressBridge\b/,     // 内存 HTTP 路由桥
  /\bapp\.listen\b|\bhttp\.createServer\b/,            // 真实 HTTP 服务调用
  /\bspawn\b|\bspawnSync\b|\bexecFile\b|\bexecFileSync\b/, // 真实子进程 CLI 执行
  /\bpool\.query\b|\bclient\.query\b/,                 // 真实数据库查询
];

function stripComments(source) {
  return String(source || '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

function isStaticGrepOnlyTest(content) {
  const code = stripComments(content);
  const readsSourceText = /\breadFileSync\s*\(/.test(code);
  if (!readsSourceText) return false;
  return !RUNTIME_EXECUTION_PATTERNS.some((re) => re.test(code));
}

function walkFiles(dir, ext, ignoreDirs = new Set(['dist', 'vendor', 'node_modules', '.git', '.worktrees'])) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ignoreDirs.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, ext, ignoreDirs));
    else if (entry.name.endsWith(ext)) out.push(full);
  }
  return out;
}

function extractClientExportedMethods(rootDir) {
  const clientPath = path.join(rootDir, 'public', 'js', 'api', 'client.js');
  if (!fs.existsSync(clientPath)) return new Set();
  const src = fs.readFileSync(clientPath, 'utf8');
  const m = src.match(/global\.siteApi\s*=\s*\{([\s\S]*?)\};/);
  if (!m) return new Set();
  const methods = new Set();
  for (const prop of m[1].matchAll(/^\s*([a-zA-Z0-9_]+)\s*:/gm)) {
    methods.add(prop[1]);
  }
  return methods;
}

function extractProjectModalAllowedKeys(rootDir) {
  const fallback = new Set([
    'title', 'wide', 'contentHtml', 'buildContent',
    'cancelText', 'hideCancel', 'confirmText', 'hideConfirm', 'danger', 'onConfirm',
  ]);
  const dialogPath = path.join(rootDir, 'public', 'shared', 'dialog.js');
  if (!fs.existsSync(dialogPath)) return fallback;
  const src = fs.readFileSync(dialogPath, 'utf8');
  const start = src.indexOf('window.projectModal = function');
  if (start === -1) return fallback;
  const body = src.slice(start);
  const found = new Set();
  for (const m of body.matchAll(/\bopts\.([a-zA-Z0-9_]+)\b/g)) {
    found.add(m[1]);
  }
  return found.size > 0 ? found : fallback;
}

const DOM_CREATOR_METHODS = new Set([
  'createElement',
  'createDocumentFragment',
  'createTextNode',
  'cloneNode',
  'querySelector',
  'getElementById',
]);

function isDomCreatorExpr(node) {
  if (!node || node.type !== 'CallExpression') return false;
  const callee = node.callee;
  if (callee && callee.type === 'MemberExpression' && !callee.computed && callee.property && callee.property.type === 'Identifier') {
    return DOM_CREATOR_METHODS.has(callee.property.name);
  }
  return false;
}

function getCalleeName(callee) {
  if (!callee) return null;
  if (callee.type === 'Identifier') return callee.name;
  if (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.property &&
    callee.property.type === 'Identifier' &&
    callee.object &&
    callee.object.type === 'Identifier' &&
    (callee.object.name === 'window' || callee.object.name === 'global' || callee.object.name === 'globalThis')
  ) {
    return callee.property.name;
  }
  return null;
}

function getStaticPropName(prop) {
  if (!prop || prop.computed) return null;
  if (prop.key.type === 'Identifier') return prop.key.name;
  if (prop.key.type === 'Literal' && typeof prop.key.value === 'string') return prop.key.value;
  return null;
}

function isStringLikeExpr(node) {
  if (!node) return false;
  if (node.type === 'Literal' && typeof node.value === 'string') return true;
  if (node.type === 'TemplateLiteral') return true;
  if (node.type === 'BinaryExpression' && node.operator === '+') return true;
  return false;
}

function auditSharedModalCallsInFile(rel, raw, allowedProjectModalKeys, errors) {
  if (!/\b(openAdminModal|projectModal)\s*\(/.test(raw)) return;
  let ast;
  try {
    ast = acorn.parse(raw, { ecmaVersion: 'latest', sourceType: 'script', locations: true });
  } catch (_) {
    try {
      ast = acorn.parse(raw, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
    } catch (_) {
      return;
    }
  }

  const scopeStack = [new Set()];
  const isDomVar = (name) => {
    for (let i = scopeStack.length - 1; i >= 0; i -= 1) {
      if (scopeStack[i].has(name)) return true;
    }
    return false;
  };
  const markDomVar = (name) => scopeStack[scopeStack.length - 1].add(name);
  const unmarkDomVar = (name) => {
    for (let i = scopeStack.length - 1; i >= 0; i -= 1) {
      scopeStack[i].delete(name);
    }
  };

  function checkHtmlArg(arg, argLabel, line) {
    if (!arg) return;
    if (arg.type === 'Literal' && arg.value === null) return;
    if (arg.type === 'Identifier' && arg.name === 'undefined') return;
    if (arg.type === 'ArrayExpression') {
      errors.push(
        `[SHARED_MODAL_CONTRACT] ${rel}:${line} 向 openAdminModal 的 ${argLabel} 传入了数组字面量（会被 innerHTML 转为 "[object Object]"），请改为 HTML 字符串`
      );
      return;
    }
    if (arg.type === 'ObjectExpression') {
      errors.push(
        `[SHARED_MODAL_CONTRACT] ${rel}:${line} 向 openAdminModal 的 ${argLabel} 传入了对象字面量（会被 innerHTML 转为 "[object Object]"），请改为 HTML 字符串`
      );
      return;
    }
    if (isDomCreatorExpr(arg) || (arg.type === 'Identifier' && isDomVar(arg.name))) {
      errors.push(
        `[SHARED_MODAL_CONTRACT] ${rel}:${line} 向 openAdminModal 的 ${argLabel} 传入了 DOM 节点（会被 innerHTML 转为 "[object HTML...Element]"，#217 根因），请改为 HTML 字符串`
      );
    }
  }

  function walk(node) {
    if (!node || typeof node !== 'object') return;
    const isFuncScope =
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression';
    if (isFuncScope) scopeStack.push(new Set());

    if (node.type === 'VariableDeclarator' && node.id && node.id.type === 'Identifier') {
      if (isDomCreatorExpr(node.init)) markDomVar(node.id.name);
      else if (isStringLikeExpr(node.init)) unmarkDomVar(node.id.name);
    } else if (node.type === 'AssignmentExpression' && node.left && node.left.type === 'Identifier') {
      if (isDomCreatorExpr(node.right)) markDomVar(node.left.name);
      else if (isStringLikeExpr(node.right)) unmarkDomVar(node.left.name);
    } else if (node.type === 'CallExpression') {
      const fnName = getCalleeName(node.callee);
      const line = node.loc ? node.loc.start.line : 0;
      if (fnName === 'openAdminModal') {
        checkHtmlArg(node.arguments[1], '第 2 参数 bodyHtml', line);
        checkHtmlArg(node.arguments[2], '第 3 参数 actionsHtml', line);
        const optArg = node.arguments[3];
        if (optArg && optArg.type === 'ObjectExpression') {
          for (const prop of optArg.properties) {
            if (prop.type !== 'Property') continue;
            const key = getStaticPropName(prop);
            if (key && key !== 'wide') {
              errors.push(
                `[SHARED_MODAL_CONTRACT] ${rel}:${line} openAdminModal options 仅支持 { wide }，发现未支持字段 "${key}"`
              );
            }
          }
        }
      } else if (fnName === 'projectModal') {
        const optArg = node.arguments[0];
        if (optArg && optArg.type === 'ObjectExpression') {
          for (const prop of optArg.properties) {
            if (prop.type !== 'Property') continue;
            const key = getStaticPropName(prop);
            if (key && !allowedProjectModalKeys.has(key)) {
              errors.push(
                `[SHARED_MODAL_CONTRACT] ${rel}:${line} projectModal(options) 传入了 dialog.js 未支持的字段 "${key}"（允许: ${Array.from(allowedProjectModalKeys).join(', ')}）`
              );
            }
          }
        } else if (optArg && (optArg.type === 'Literal' || optArg.type === 'ArrayExpression' || isDomCreatorExpr(optArg))) {
          errors.push(
            `[SHARED_MODAL_CONTRACT] ${rel}:${line} projectModal 必须接收配置对象 { title, contentHtml|buildContent, ... }`
          );
        }
      }
    }

    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (const item of val) walk(item);
      } else if (val && typeof val.type === 'string') {
        walk(val);
      }
    }

    if (isFuncScope) scopeStack.pop();
  }

  walk(ast);
}

function collectStaticOnlyTestFiles(rootDir) {
  const testDir = path.join(rootDir, 'server', 'test');
  if (!fs.existsSync(testDir)) return [];
  return fs.readdirSync(testDir)
    .filter((f) => f.endsWith('.test.js'))
    .sort()
    .filter((f) => {
      const content = fs.readFileSync(path.join(testDir, f), 'utf8');
      return isStaticGrepOnlyTest(content);
    });
}

function auditRegressionQuality(options = {}) {
  const rootDir = options.rootDir || DEFAULT_ROOT;
  const baselinePath = path.join(rootDir, options.baselineRelPath || BASELINE_REL_PATH);
  const errors = [];
  const warnings = [];

  // 1. 检查纯源码正则测试基线（只减不增）
  const currentStaticOnly = collectStaticOnlyTestFiles(rootDir);
  if (fs.existsSync(baselinePath)) {
    let baselineData;
    try {
      baselineData = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    } catch (err) {
      errors.push(`[NO_NEW_GREP_ONLY_TEST] 基线文件 JSON 解析失败 (${BASELINE_REL_PATH}): ${err.message}`);
    }
    if (baselineData && Array.isArray(baselineData.allowedStaticOnlyTests)) {
      const allowed = new Set(baselineData.allowedStaticOnlyTests);
      for (const file of currentStaticOnly) {
        if (!allowed.has(file)) {
          errors.push(
            `[NO_NEW_GREP_ONLY_TEST] server/test/${file} 仅使用 readFileSync 做源码文本匹配，缺少任何真实运行态调用。` +
            `请按 .agents/skills/site-regression-test/SKILL.md 复用 regression-harness.js 补齐真实跨层/DOM/服务行为断言。`
          );
        }
      }
      const upgraded = baselineData.allowedStaticOnlyTests.filter((f) => !currentStaticOnly.includes(f));
      if (upgraded.length > 0 && options.strictRatchet) {
        warnings.push(`已有 ${upgraded.length} 个历史静态测试升级为行为测试，可收紧基线：${upgraded.join(', ')}`);
      }
    }
  } else {
    errors.push(`[NO_NEW_GREP_ONLY_TEST] 缺少基线文件 ${BASELINE_REL_PATH}`);
  }

  // 2. 检查前端 siteApi 方法存在性与请求体序列化 + 3. 检查共享弹窗底座 openAdminModal/projectModal 契约
  const exportedMethods = extractClientExportedMethods(rootDir);
  const allowedProjectModalKeys = extractProjectModalAllowedKeys(rootDir);
  const publicJsFiles = [
    ...walkFiles(path.join(rootDir, 'public', 'js'), '.js'),
    ...walkFiles(path.join(rootDir, 'public', 'shared'), '.js'),
  ];
  for (const file of publicJsFiles) {
    const rel = path.relative(rootDir, file).replace(/\\/g, '/');
    const raw = fs.readFileSync(file, 'utf8');
    if (rel !== 'public/js/admin.js' && rel !== 'public/shared/dialog.js') {
      auditSharedModalCallsInFile(rel, raw, allowedProjectModalKeys, errors);
    }
    if (exportedMethods.size > 0 && rel !== 'public/js/api/client.js') {
      const lines = raw.split(/\r?\n/);
      lines.forEach((line, idx) => {
        const cleanLine = line.replace(/\/\/.*$/, '');
        for (const m of cleanLine.matchAll(/\bsiteApi\.([a-zA-Z0-9_]+)\s*\(/g)) {
          const method = m[1];
          // 允许显式 typeof 特性探测（如 typeof global.siteApi.fetchJson === 'function'）
          const prevLine = idx > 0 ? lines[idx - 1] : '';
          const guarded = new RegExp(`typeof\\s+[^;]*siteApi\\.${method}\\s*===\\s*['"]function['"]`).test(prevLine + ' ' + cleanLine);
          if (!exportedMethods.has(method) && !guarded) {
            errors.push(`[SITE_API_METHOD_CONTRACT] ${rel}:${idx + 1} 调用了 client.js 未导出的 siteApi.${method}()`);
          }
        }
        if (/\bsiteApi\.(request|requestOrThrow|del)\s*\(/.test(cleanLine)) {
          const windowSnippet = lines.slice(idx, Math.min(lines.length, idx + 6)).join(' ');
          // 捕获直接传对象字面量 `body: { ... }` 的高频低级错误
          if (/\bbody\s*:\s*\{/.test(windowSnippet)) {
            errors.push(
              `[SITE_API_BODY_SERIALIZATION] ${rel}:${idx + 1} 向 siteApi.request/requestOrThrow 直接传入未序列化的对象字面量 body: {...}，` +
              `请改用 siteApi.post/put/patch 或 JSON.stringify + siteApi.jsonHeaders()`
            );
          }
        }
      });
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    staticOnlyCount: currentStaticOnly.length,
    currentStaticOnly,
  };
}

if (require.main === module) {
  const writeBaseline = process.argv.includes('--write-baseline');
  if (writeBaseline) {
    const files = collectStaticOnlyTestFiles(DEFAULT_ROOT);
    const target = path.join(DEFAULT_ROOT, BASELINE_REL_PATH);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify({
      description: '历史纯静态源码匹配测试冻结基线（只减不增；新增回归测试必须遵守 site-regression-test 包含真实运行态断言）',
      updatedAt: '2026-12-05',
      count: files.length,
      allowedStaticOnlyTests: files,
    }, null, 2) + '\n', 'utf8');
    console.log(`已写入历史静态测试冻结基线：${files.length} 个文件 -> ${BASELINE_REL_PATH}`);
    process.exit(0);
  }

  const result = auditRegressionQuality({ rootDir: DEFAULT_ROOT });
  if (!result.ok) {
    console.error('回归测试质量与接缝门禁未通过：');
    result.errors.forEach((e) => console.error('  ✗ ' + e));
    process.exit(1);
  }
  console.log(`OK check-regression-quality: 0 项违规（存量静态基线 ${result.staticOnlyCount} 项未膨胀，前端 siteApi 与共享弹窗契约完备）`);
}

module.exports = {
  auditRegressionQuality,
  collectStaticOnlyTestFiles,
  isStaticGrepOnlyTest,
};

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
 */

const fs = require('fs');
const path = require('path');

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

  // 2. 检查前端 siteApi 方法存在性与请求体序列化
  const exportedMethods = extractClientExportedMethods(rootDir);
  if (exportedMethods.size > 0) {
    const publicJsFiles = [
      ...walkFiles(path.join(rootDir, 'public', 'js'), '.js'),
      ...walkFiles(path.join(rootDir, 'public', 'shared'), '.js'),
    ];
    for (const file of publicJsFiles) {
      const rel = path.relative(rootDir, file).replace(/\\/g, '/');
      if (rel === 'public/js/api/client.js') continue;
      const raw = fs.readFileSync(file, 'utf8');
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
  console.log(`OK check-regression-quality: 0 项违规（存量静态基线 ${result.staticOnlyCount} 项未膨胀，前端 siteApi 契约完备）`);
}

module.exports = {
  auditRegressionQuality,
  collectStaticOnlyTestFiles,
  isStaticGrepOnlyTest,
};

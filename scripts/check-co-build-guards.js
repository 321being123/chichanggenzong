#!/usr/bin/env node
'use strict';

/**
 * 共建工作流防复发秒级静态门禁（check:guards）
 *
 * 针对近一个月（0.9.2.18 ~ 0.9.6.23）反复出现或违反既有文字规范的高频缺陷，
 * 将文字铁律固化为提交前（.githooks/pre-commit）与 CI（syntax-check）的毫秒级机器拦截：
 *   1. 生产数据库迁移权限红线：禁止 CREATE EXTENSION（防 187 回滚）、禁止无条件 CREATE SCHEMA IF NOT EXISTS（防 170/209 越权）、禁止未登记业务 Schema（防 210 classroom 返工）；
 *   2. 全站前端请求通道唯一性：public/js/** 与 public/shared/** 除 client.js / telemetry.js 外，零容忍拦截裸调 fetch()（防 0.9.6.21 82ef7b6c -> 87278c09 -> #200 事故链）；
 *   3. 全站前端 CSS/HTML/JS 令牌完备性：跨 .css / .html / .js 模板零容忍拦截无兜底未定义 var(--*)（防 0.9.6.6 175 处失效变量复发）；
 *   4. 前端内容哈希产物同步性：校验 public/dist/manifest.json 与哈希产物一致，且 --staged 模式下禁止改了前端源码却漏暂存 public/dist（防 0.9.6.18 0cb858c2 漏编）。
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const acorn = require('acorn');
const walk = require('acorn-walk');

const ROOT = path.resolve(__dirname, '..');

const HISTORICAL_MIGRATIONS = new Set(['era01CoreSchema.js']);
const AUTHORIZED_SCHEMAS = new Set([
  'public',
  'ops',
  'core',
  'market',
  'fundamental',
  'event',
  'analytics',
  'information_schema',
  'pg_catalog',
]);

const ALLOWED_RAW_FETCH_FILES = new Set([
  'public/js/api/client.js',
  'public/shared/telemetry.js',
]);

// 2026-12-28 Item 11：八个拆删巨石文件的非空行预算上限（均严格低于拆前基线，只降不升）
const MONOLITH_LINE_BUDGETS = Object.freeze({
  'server/services/stockSelectionService.js': { baseline: 4818, maxNonEmptyLines: 3650 },
  'server/repositories/stockSelectionRepository.js': { baseline: 3294, maxNonEmptyLines: 1800 },
  'public/js/admin.js': { baseline: 3003, maxNonEmptyLines: 1400 },
  'public/shared/style.css': { baseline: 2739, maxNonEmptyLines: 2450 },
  'server/services/classroomPrecheckService.js': { baseline: 2721, maxNonEmptyLines: 1400 },
  'public/index.html': { baseline: 2617, maxNonEmptyLines: 1750 },
  'public/css/knowledge.css': { baseline: 2481, maxNonEmptyLines: 2050 },
  'public/js/classroom.js': { baseline: 2374, maxNonEmptyLines: 1500 },
});

// 2026-12-28 Items 08 & 11：前端请求控制收口守卫
const ALLOWED_RAW_ABORT_CONTROLLER_FILES = new Set([
  'public/js/api/client.js',
]);

// 已完成逐文件复核的存量序号管理白名单（只减不增；新增 Presenter/View 必须使用 siteApi.createRequestScope）
const LEGACY_REQUEST_SEQ_ALLOWLIST = Object.freeze({
  'public/js/presenters/admin-presenter.js': '存量后台列表刷新序号，待后续批次迁入 createRequestScope',
  'public/js/presenters/arbitrage-presenter.js': '主列表/详情已接入 createRequestScope；保留 unreadSeq/seenSeq 写提交与轮询序号',
  'public/js/presenters/bond-analysis-presenter.js': '存量个债详情与联想防竞态序号',
  'public/js/presenters/bond-cycle-presenter.js': '存量周期图刷新序号',
  'public/js/presenters/bond-list-presenter.js': '主列表已接入 createRequestScope；保留 pref/held/export 分流序号',
  'public/js/presenters/bond-redemption-presenter.js': '存量强赎列表序号',
  'public/js/presenters/bond-revision-presenter.js': '存量下修列表序号',
  'public/js/presenters/bond-safety-presenter.js': '存量安全性列表序号',
  'public/js/presenters/bond-valuation-presenter.js': '存量估值列表与详情序号',
  'public/js/presenters/courses-presenter.js': '存量课程/课时/作业状态机序号',
  'public/js/presenters/feedback-presenter.js': '存量反馈列表/详情/评论序号',
  'public/js/presenters/knowledge-presenter.js': '含编辑器脏状态 docChangeSeq（误报）及存量列表序号',
  'public/js/presenters/market-cycle-metrics-presenter.js': '存量市场周期指标序号',
  'public/js/presenters/market-volatility-presenter.js': '存量格雷厄姆历史序号',
  'public/js/presenters/notifications-presenter.js': '存量通知分页游标与详情序号',
  'public/js/presenters/position-comparison-presenter.js': '存量标杆对比序号',
  'public/js/presenters/security-hub-presenter.js': '存量证券全景上下文与评论序号',
  'public/js/presenters/session-presenter.js': '常驻通知铃铛轮询序号',
  'public/js/presenters/stock-analysis-presenter.js': '存量个股分析多面板序号',
  'public/js/presenters/stock-selection-presenter.js': '已接入 createRequestScope；保留策略切换代次辅助计数',
  'public/js/views/account-bootstrap.js': '账户摘要/持仓/完整读取状态代次与并发守卫',
  'public/js/views/admin-courses-view.js': '后台课程附件上传序号',
  'public/js/views/classroom-teacher-view.js': '沙盘教师端预检/预览创建请求序号',
  'public/js/views/courses-view.js': '课时视频/附件交互局部序号',
});

const RUNTIME_DYNAMIC_CSS_VARS = new Set([
  '--mobile-viewport-height',
  '--mobile-viewport-top',
]);

function toPosix(relPath) {
  return relPath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function collectFiles(dir, exts, excludeDirs = new Set(['node_modules', 'dist', 'vendor', '.git', '.worktrees'])) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (excludeDirs.has(entry.name)) continue;
      out.push(...collectFiles(full, exts, excludeDirs));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out.sort();
}

function stripJsComments(src) {
  return String(src)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

function stripSqlAndJsComments(src, isSqlFile = false) {
  const base = stripJsComments(src);
  return isSqlFile ? base.replace(/--[^\n]*/g, '') : base;
}

function stripCssAndHtmlComments(src) {
  return String(src)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/<!--[\s\S]*?-->/g, '');
}

/**
 * 1. 数据库迁移生产权限红线检查
 */
function auditMigrationGuards(migrationsDir = path.join(ROOT, 'server', 'db', 'migrations'), options = {}) {
  const historical = options.historical || HISTORICAL_MIGRATIONS;
  const authorizedSchemas = options.authorizedSchemas || AUTHORIZED_SCHEMAS;
  const violations = [];
  if (!fs.existsSync(migrationsDir)) return violations;

  const files = collectFiles(migrationsDir, ['.js', '.sql']);
  for (const full of files) {
    const base = path.basename(full);
    const rel = options.rootDir ? toPosix(path.relative(options.rootDir, full)) : base;
    if (historical.has(base)) continue;

    const raw = fs.readFileSync(full, 'utf8');
    const clean = stripSqlAndJsComments(raw, full.endsWith('.sql'));

    if (/\bCREATE\s+EXTENSION\b/i.test(clean)) {
      violations.push(`${rel}: 禁止在迁移中使用 CREATE EXTENSION（生产迁移角色无库级扩展权限，PostgreSQL 13+ 内置 gen_random_uuid()）`);
    }

    if (/\bCREATE\s+SCHEMA\s+IF\s+NOT\s+EXISTS\b/i.test(clean)) {
      violations.push(`${rel}: 禁止使用无条件 CREATE SCHEMA IF NOT EXISTS（生产角色无库级 CREATE 权限会直接回滚，请改用 information_schema.schemata + ensureSchema）`);
    }

    for (const m of clean.matchAll(/\bensureSchema\s*\(\s*['"]([a-zA-Z_][a-zA-Z0-9_]*)['"]\s*\)/g)) {
      const schema = m[1].toLowerCase();
      if (!authorizedSchemas.has(schema)) {
        violations.push(`${rel}: ensureSchema('${m[1]}') 使用了未授权的新模式（生产库仅预建 ${Array.from(authorizedSchemas).slice(0, 7).join('/')}）`);
      }
    }

    for (const m of clean.matchAll(/\bCREATE\s+SCHEMA\s+([a-zA-Z_][a-zA-Z0-9_]*)\b/gi)) {
      const token = m[1].toLowerCase();
      if (token === 'if') continue;
      if (!authorizedSchemas.has(token)) {
        violations.push(`${rel}: CREATE SCHEMA ${m[1]} 使用了未授权的新模式（生产库无建新模式权限）`);
      }
    }

    for (const m of clean.matchAll(/\bCREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z_][a-zA-Z0-9_]*)\s*\./gi)) {
      const schema = m[1].toLowerCase();
      if (!authorizedSchemas.has(schema)) {
        violations.push(`${rel}: CREATE TABLE ${m[1]}.* 引用了未授权模式 "${m[1]}"（请归入 public/ops/core/market/fundamental/event/analytics）`);
      }
    }
  }
  return violations;
}

/**
 * 2. 全站前端禁止绕过 siteApi 裸调 fetch()
 */
function auditFrontendRawFetch(rootDir = ROOT, options = {}) {
  const allowed = options.allowedFiles || ALLOWED_RAW_FETCH_FILES;
  const violations = [];
  const files = [
    ...collectFiles(path.join(rootDir, 'public', 'js'), ['.js']),
    ...collectFiles(path.join(rootDir, 'public', 'shared'), ['.js']),
  ];

  for (const full of files) {
    const rel = toPosix(path.relative(rootDir, full));
    if (allowed.has(rel)) continue;
    const src = fs.readFileSync(full, 'utf8');
    let ast;
    try {
      ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'script', locations: true });
    } catch (_) {
      try {
        ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
      } catch (parseErr) {
        violations.push(`${rel}: JS 语法解析失败 (${parseErr.message})`);
        continue;
      }
    }

    walk.simple(ast, {
      CallExpression(node) {
        const callee = node.callee;
        let isRawFetch = false;
        if (callee.type === 'Identifier' && callee.name === 'fetch') {
          isRawFetch = true;
        } else if (
          callee.type === 'MemberExpression' &&
          !callee.computed &&
          callee.property &&
          callee.property.name === 'fetch' &&
          callee.object &&
          callee.object.type === 'Identifier' &&
          ['window', 'globalThis', 'self'].includes(callee.object.name)
        ) {
          isRawFetch = true;
        }
        if (isRawFetch) {
          const line = node.loc && node.loc.start ? node.loc.start.line : '?';
          violations.push(`${rel}:${line}: 禁止绕过 window.siteApi 直接调用 fetch()，请统一经 public/js/api/client.js 发起请求`);
        }
      },
    });
  }
  return violations;
}

/**
 * 3. 全站 CSS / HTML / JS 模板自定义属性 var(--*) 完备性检查
 */
function auditCssCustomProperties(rootDir = ROOT, options = {}) {
  const dynamicVars = options.dynamicVars || RUNTIME_DYNAMIC_CSS_VARS;
  const definedVars = new Set(dynamicVars);

  const cssFiles = [
    ...collectFiles(path.join(rootDir, 'public'), ['.css']),
    ...collectFiles(path.join(rootDir, 'server', 'views'), ['.css']),
  ];
  const htmlFiles = [
    ...collectFiles(path.join(rootDir, 'public'), ['.html']),
    ...collectFiles(path.join(rootDir, 'server', 'views'), ['.html']),
  ];
  const jsFiles = [
    ...collectFiles(path.join(rootDir, 'public', 'js'), ['.js']),
    ...collectFiles(path.join(rootDir, 'public', 'shared'), ['.js']),
  ];

  for (const full of [...cssFiles, ...htmlFiles, ...jsFiles]) {
    const raw = fs.readFileSync(full, 'utf8');
    for (const m of raw.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) {
      definedVars.add(m[1]);
    }
    for (const m of raw.matchAll(/setProperty\s*\(\s*['"](--[a-zA-Z0-9_-]+)['"]/g)) {
      definedVars.add(m[1]);
    }
  }

  const violations = [];
  const scanTargets = [
    ...cssFiles.map((f) => ({ full: f, kind: 'css' })),
    ...htmlFiles.map((f) => ({ full: f, kind: 'html' })),
    ...jsFiles.map((f) => ({ full: f, kind: 'js' })),
  ];

  for (const { full, kind } of scanTargets) {
    const rel = toPosix(path.relative(rootDir, full));
    const raw = fs.readFileSync(full, 'utf8');
    const clean = kind === 'js' ? stripJsComments(raw) : stripCssAndHtmlComments(raw);
    for (const m of clean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)\s*\)/g)) {
      const varName = m[1];
      if (!definedVars.has(varName)) {
        violations.push(`${rel}: 引用了未定义且无兜底值的 CSS 变量 var(${varName})`);
      }
    }
  }
  return violations;
}

/**
 * 4. 前端构建产物一致性与暂存完整性检查
 */
function auditFrontendBuildSync(rootDir = ROOT, options = {}) {
  const violations = [];
  const buildScript = path.join(rootDir, 'scripts', 'build-frontend.js');
  if (!fs.existsSync(buildScript)) return violations;

  const res = spawnSync(process.execPath, [buildScript, '--check'], {
    cwd: rootDir,
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    const detail = String(res.stderr || res.stdout || '').trim().split(/\r?\n/)[0] || '哈希产物与源码不一致';
    violations.push(`public/dist 构建产物未同步 (${detail}) —— 修改前端文件后请运行 npm.cmd run build:frontend`);
    return violations;
  }

  if (options.staged) {
    const stagedRes = spawnSync('git', ['diff', '--cached', '--name-only'], {
      cwd: rootDir,
      encoding: 'utf8',
    });
    const unstagedDistRes = spawnSync('git', ['status', '--porcelain', '--', 'public/dist'], {
      cwd: rootDir,
      encoding: 'utf8',
    });
    if (stagedRes.status === 0 && unstagedDistRes.status === 0) {
      const stagedFiles = String(stagedRes.stdout || '')
        .split(/\r?\n/)
        .map((s) => toPosix(s.trim()))
        .filter(Boolean);
      const touchedPublicSrc = stagedFiles.some(
        (f) => f.startsWith('public/') && !f.startsWith('public/dist/') && !f.startsWith('public/vendor/') && f !== 'public/changelog.json'
      );
      const dirtyUnstagedDist = String(unstagedDistRes.stdout || '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && (/^\?\?/.test(line) || /^.[MD]/.test(line) || line.startsWith('M ') === false && /[MD?]/.test(line[1] || '')));
      // 更精确检查工作区是否有未暂存的 public/dist 变更
      const rawPorcelain = String(unstagedDistRes.stdout || '').split(/\r?\n/).filter(Boolean);
      const hasUnstagedDist = rawPorcelain.some((line) => {
        const y = line[1];
        return line.startsWith('??') || (y && y !== ' ');
      });
      if (touchedPublicSrc && hasUnstagedDist) {
        violations.push('暂存区包含 public/ 前端源码改动，但 public/dist 仍有未暂存的构建产物变更，请将 public/dist 一并精确 git add');
      }
    }
  }
  return violations;
}

function countNonEmptyLines(src) {
  return String(src || '').split(/\r?\n/).filter((line) => line.trim().length > 0).length;
}

/**
 * 5. 八个清退巨石文件的非空行预算守卫（防回涨）
 */
function auditMonolithLineBudgets(rootDir = ROOT, options = {}) {
  const budgets = options.budgets || MONOLITH_LINE_BUDGETS;
  const violations = [];
  for (const [rel, spec] of Object.entries(budgets)) {
    const full = path.join(rootDir, rel);
    if (!fs.existsSync(full)) continue;
    const actual = countNonEmptyLines(fs.readFileSync(full, 'utf8'));
    if (actual > spec.maxNonEmptyLines) {
      violations.push(
        `${rel}: 非空行数 ${actual} 超出拆后预算上限 ${spec.maxNonEmptyLines}（拆前基线 ${spec.baseline}），禁止继续向巨石文件堆叠逻辑`
      );
    }
  }
  return violations;
}

/**
 * 6. 前端请求控制守卫：禁止绕过 client.js 裸建 AbortController，禁止在新增 Presenter/View 中手写请求序号
 */
function auditFrontendRequestControl(rootDir = ROOT, options = {}) {
  const allowedAbort = options.allowedAbortFiles || ALLOWED_RAW_ABORT_CONTROLLER_FILES;
  const seqAllowlist = options.seqAllowlist || LEGACY_REQUEST_SEQ_ALLOWLIST;
  const violations = [];
  const files = [
    ...collectFiles(path.join(rootDir, 'public', 'js'), ['.js']),
    ...collectFiles(path.join(rootDir, 'public', 'shared'), ['.js']),
  ];
  const MANUAL_SEQ_RE = /(?:\+\+\s*[a-zA-Z0-9_$.]*(?:seq|Seq|Sequence)\b|\b[a-zA-Z0-9_$.]*(?:seq|Seq|Sequence)\s*(?:\+\+|=\s*\(?[a-zA-Z0-9_$.]*(?:seq|Seq|Sequence)[^;\n]*\+\s*1))/;

  for (const full of files) {
    const rel = toPosix(path.relative(rootDir, full));
    const clean = stripJsComments(fs.readFileSync(full, 'utf8'));

    if (!allowedAbort.has(rel) && /\bnew\s+AbortController\s*\(/.test(clean)) {
      violations.push(
        `${rel}: 禁止在业务前端代码中直接 new AbortController()，请统一使用 window.siteApi.createRequestScope`
      );
    }

    const isPresenterOrView = rel.startsWith('public/js/presenters/') || rel.startsWith('public/js/views/');
    if (isPresenterOrView && !Object.prototype.hasOwnProperty.call(seqAllowlist, rel) && MANUAL_SEQ_RE.test(clean)) {
      violations.push(
        `${rel}: 禁止在新增/已迁移 Presenter 或 View 中手写请求序号守卫，请统一使用 window.siteApi.createRequestScope`
      );
    }
  }
  return violations;
}

function runCoBuildGuards(rootDir = ROOT, options = {}) {
  const violations = [
    ...auditMigrationGuards(path.join(rootDir, 'server', 'db', 'migrations'), { rootDir }),
    ...auditFrontendRawFetch(rootDir),
    ...auditCssCustomProperties(rootDir),
    ...auditMonolithLineBudgets(rootDir),
    ...auditFrontendRequestControl(rootDir),
    ...(options.skipBuildCheck ? [] : auditFrontendBuildSync(rootDir, { staged: Boolean(options.staged) })),
  ];
  return violations;
}

if (require.main === module) {
  const staged = process.argv.includes('--staged');
  const violations = runCoBuildGuards(ROOT, { staged });
  if (violations.length > 0) {
    console.error(`FAIL check-co-build-guards: 发现 ${violations.length} 项共建规范违规：`);
    for (const v of violations) {
      console.error(`  - ${v}`);
    }
    process.exit(1);
  }
  console.log('OK check-co-build-guards: 0 项违规（迁移权限安全、前端 siteApi 通道唯一、CSS 令牌完备、八文件行预算与请求控制收口、public/dist 同步）');
}

module.exports = {
  AUTHORIZED_SCHEMAS,
  HISTORICAL_MIGRATIONS,
  ALLOWED_RAW_FETCH_FILES,
  MONOLITH_LINE_BUDGETS,
  ALLOWED_RAW_ABORT_CONTROLLER_FILES,
  LEGACY_REQUEST_SEQ_ALLOWLIST,
  countNonEmptyLines,
  auditMigrationGuards,
  auditFrontendRawFetch,
  auditCssCustomProperties,
  auditMonolithLineBudgets,
  auditFrontendRequestControl,
  auditFrontendBuildSync,
  runCoBuildGuards,
};

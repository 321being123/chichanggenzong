// @test-tier: pure
'use strict';

/**
 * 共建工作流防复发门禁与工作树初始化红绿破坏性回归测试
 *
 * 覆盖：
 *   1. auditMigrationGuards：拦截 CREATE EXTENSION、CREATE SCHEMA IF NOT EXISTS、未授权新 Schema（187/209/210 事故），放行注释与 ensureSchema('ops')；
 *   2. auditFrontendRawFetch：AST 级拦截 public/js 与 public/shared 绕过 siteApi 的裸 fetch / window.fetch（0.9.6.21 82ef7b6c 事故），放行 client.js / telemetry.js；
 *   3. auditCssCustomProperties：跨 .css / .html / .js 模板拦截无兜底未定义 var(--*)（0.9.6.6 175 处失效变量事故），放行有 fallback 或动态注册令牌；
 *   4. initWorktree：隔离临时目录演练 --check 检测缺口、幂等创建目录联接与种子文件，严守不覆盖已有 .env；
 *   5. 当前真实代码库全量通过 runCoBuildGuards 零违规。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  auditMigrationGuards,
  auditFrontendRawFetch,
  auditCssCustomProperties,
  runCoBuildGuards,
} = require('../../scripts/check-co-build-guards');
const { initWorktree } = require('../../scripts/init-worktree');

const ROOT = path.resolve(__dirname, '..', '..');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cobuild-guard-test-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

let passed = 0;
function runCase(name, fn) {
  fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

console.log('=== 共建工作流静态门禁与工作树装配回归 ===');

runCase('COBUILD-01: 迁移权限门禁精准拦截 CREATE EXTENSION、无条件建模式与越权新 Schema', () => {
  withTempDir((tmp) => {
    const migDir = path.join(tmp, 'migrations');
    fs.mkdirSync(migDir, { recursive: true });

    // 合规迁移：注释里提及违规语句不误报，ensureSchema('ops') 与已授权表名前缀正常通过
    fs.writeFileSync(
      path.join(migDir, 'era99Valid.js'),
      `
      // 不要写 CREATE EXTENSION pgcrypto 或 CREATE SCHEMA IF NOT EXISTS classroom
      async function up(pool) {
        await ensureSchema('ops');
        await pool.query('CREATE TABLE IF NOT EXISTS public.valid_items (id int)');
      }
      `,
      'utf8'
    );
    assert.deepEqual(auditMigrationGuards(migDir), [], '合规迁移不应报错');

    // 注入 3 类真实历史事故写法 -> 必须全部变红
    fs.writeFileSync(
      path.join(migDir, 'era100BadExt.js'),
      `await pool.query('CREATE EXTENSION IF NOT EXISTS pgcrypto');`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(migDir, 'era101BadIfNotExists.js'),
      `await pool.query('CREATE SCHEMA IF NOT EXISTS ops');`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(migDir, 'era102BadUnauthorizedSchema.js'),
      `
      await ensureSchema('classroom');
      await pool.query('CREATE TABLE IF NOT EXISTS classroom.sessions (id int)');
      `,
      'utf8'
    );

    const violations = auditMigrationGuards(migDir);
    assert.ok(violations.some((v) => v.includes('era100BadExt.js') && v.includes('CREATE EXTENSION')));
    assert.ok(violations.some((v) => v.includes('era101BadIfNotExists.js') && v.includes('CREATE SCHEMA IF NOT EXISTS')));
    assert.ok(violations.some((v) => v.includes('era102BadUnauthorizedSchema.js') && v.includes("ensureSchema('classroom')")));
    assert.ok(violations.some((v) => v.includes('era102BadUnauthorizedSchema.js') && v.includes('CREATE TABLE classroom.*')));
  });
});

runCase('COBUILD-02: 前端请求通道门禁拦截裸 fetch / window.fetch 并放行唯一客户端', () => {
  withTempDir((tmp) => {
    fs.mkdirSync(path.join(tmp, 'public', 'js', 'api'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'public', 'shared'), { recursive: true });

    fs.writeFileSync(
      path.join(tmp, 'public', 'js', 'api', 'client.js'),
      `window.siteApi = { request: (u, o) => fetch(u, o) };`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmp, 'public', 'js', 'feature-ok.js'),
      `// fetch('/commented-out') 不误报\nwindow.siteApi.get('/api/items');`,
      'utf8'
    );
    assert.deepEqual(auditFrontendRawFetch(tmp), [], '仅经 siteApi 发起请求应零违规');

    // 注入裸 fetch 与 window.fetch 事故样本
    fs.writeFileSync(
      path.join(tmp, 'public', 'js', 'feature-bad.js'),
      `async function load() { const r = await fetch('/api/x'); return window.fetch('/api/y'); }`,
      'utf8'
    );
    const violations = auditFrontendRawFetch(tmp);
    assert.equal(violations.length, 2, '应精准捕获两处裸 fetch 调用');
    assert.ok(violations[0].includes('public/js/feature-bad.js:1'));
  });
});

runCase('COBUILD-03: 全站 CSS/HTML/JS 自定义属性门禁拦截无兜底未定义 var(--*)', () => {
  withTempDir((tmp) => {
    fs.mkdirSync(path.join(tmp, 'public', 'shared'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'public', 'js'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'server', 'views'), { recursive: true });

    fs.writeFileSync(
      path.join(tmp, 'public', 'shared', 'style.css'),
      `:root { --bg-surface: #ffffff; --primary: #2563eb; } .card { background: var(--bg-surface); border-color: var(--legacy-missing, #e5e7eb); }`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmp, 'public', 'js', 'dynamic.js'),
      `document.documentElement.style.setProperty('--runtime-accent', '#111'); const html = '<span style="color: var(--runtime-accent)">ok</span>';`,
      'utf8'
    );
    assert.deepEqual(auditCssCustomProperties(tmp), [], '已声明变量、带 fallback 变量与 setProperty 动态变量均应通过');

    // 在 HTML 与 JS 模板分别注入无兜底未定义变量 -> 必须变红
    fs.writeFileSync(
      path.join(tmp, 'server', 'views', 'broken.html'),
      `<style>.bad { color: var(--ghost-text-color); }</style>`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmp, 'public', 'js', 'broken-inline.js'),
      `const tpl = '<div style="background: var(--ghost-bg-token)"></div>';`,
      'utf8'
    );
    const violations = auditCssCustomProperties(tmp);
    assert.ok(violations.some((v) => v.includes('server/views/broken.html') && v.includes('--ghost-text-color')));
    assert.ok(violations.some((v) => v.includes('public/js/broken-inline.js') && v.includes('--ghost-bg-token')));
  });
});

runCase('COBUILD-04: worktree:init 幂等装配目录联接、拷贝配置且绝不覆盖已有 .env', () => {
  withTempDir((tmp) => {
    const fakeMain = path.join(tmp, 'main-repo');
    const fakeWt = path.join(tmp, 'wt-feature');
    fs.mkdirSync(path.join(fakeMain, 'node_modules', 'dummy-pkg'), { recursive: true });
    fs.mkdirSync(path.join(fakeMain, 'venv', 'Scripts'), { recursive: true });
    fs.mkdirSync(path.join(fakeMain, 'server', 'data', 'models'), { recursive: true });
    fs.writeFileSync(path.join(fakeMain, '.env'), 'PGDATABASE=portfolio\n', 'utf8');
    fs.mkdirSync(fakeWt, { recursive: true });

    // 1. checkOnly 应检出待装配项且不产生副作用
    const dry = initWorktree({
      worktreeRoot: fakeWt,
      mainRepoRoot: fakeMain,
      checkOnly: true,
      skipGitCheck: true,
    });
    assert.ok(dry.actions.some((a) => a.status === 'would_link'));
    assert.ok(!fs.existsSync(path.join(fakeWt, '.env')), 'checkOnly 不得写入文件');

    // 2. 正式初始化应联接目录、拷贝 .env 并生成最小 holidays.json
    const applied = initWorktree({
      worktreeRoot: fakeWt,
      mainRepoRoot: fakeMain,
      checkOnly: false,
      skipGitCheck: true,
    });
    assert.ok(fs.existsSync(path.join(fakeWt, 'node_modules', 'dummy-pkg')));
    assert.ok(fs.existsSync(path.join(fakeWt, 'venv', 'Scripts')));
    assert.equal(fs.readFileSync(path.join(fakeWt, '.env'), 'utf8'), 'PGDATABASE=portfolio\n');
    assert.ok(JSON.parse(fs.readFileSync(path.join(fakeWt, 'data', 'holidays.json'), 'utf8')).CN.length >= 1);
    assert.ok(applied.actions.some((a) => a.status === 'linked'));

    // 3. 修改工作树自身 .env 后再次执行 -> 幂等保留工作树自身配置，不覆盖
    fs.writeFileSync(path.join(fakeWt, '.env'), 'PGDATABASE=portfolio_wt_custom\n', 'utf8');
    const rerun = initWorktree({
      worktreeRoot: fakeWt,
      mainRepoRoot: fakeMain,
      checkOnly: false,
      skipGitCheck: true,
    });
    assert.equal(fs.readFileSync(path.join(fakeWt, '.env'), 'utf8'), 'PGDATABASE=portfolio_wt_custom\n');
    assert.ok(rerun.actions.every((a) => a.status === 'ready'));
  });
});

runCase('COBUILD-05: 真实仓库全量通过 runCoBuildGuards 四重门禁', () => {
  const violations = runCoBuildGuards(ROOT);
  assert.deepEqual(violations, [], '真实仓库不应存在任何共建门禁违规：\n' + violations.join('\n'));
});

console.log(`结果：${passed} 通过，0 失败`);

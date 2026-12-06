#!/usr/bin/env node
'use strict';

/**
 * 独立开发工作树（worktree）标准环境一键初始化 / 自检工具（worktree:init）
 *
 * 解决多 Agent 并行创建 git worktree 后漏连 venv / node_modules / server/data/models、
 * 漏拷 .env 与最小 holidays.json，导致将“新工作树未初始化”误判为“本机环境缺包”（如 d3acc4ce）
 * 或漏开 .githooks 导致门禁空转的问题。
 *
 * 用法：
 *   npm.cmd run worktree:init            # 幂等补齐当前 worktree 所需联接与基础本地文件（不改共享 Git 配置）
 *   npm.cmd run worktree:init -- --check # 只读检查当前 worktree 就绪状态
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const DEFAULT_MINIMAL_HOLIDAYS = JSON.stringify(
  {
    CN: ['2026-01-01', '2026-01-02', '2026-10-01'],
    HK: ['2026-01-01', '2026-12-25'],
  },
  null,
  2
) + '\n';

function resolveMainRepoRoot(cwd) {
  const res = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd, encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error('当前目录不是有效的 Git 仓库或工作树：' + String(res.stderr || '').trim());
  }
  const commonDir = path.resolve(cwd, String(res.stdout || '').trim());
  return path.dirname(commonDir);
}

function resolveWorktreeRoot(cwd) {
  const res = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error('无法解析工作树根目录：' + String(res.stderr || '').trim());
  }
  return path.resolve(String(res.stdout || '').trim());
}

function inspectHooksStatus(cwd) {
  const res = spawnSync('git', ['config', '--get', 'core.hooksPath'], { cwd, encoding: 'utf8' });
  const configured = res.status === 0 ? String(res.stdout || '').trim() : '';
  return {
    configured,
    active: configured === '.githooks',
  };
}

function ensureJunctionOrSymlink(sourceDir, targetDir, checkOnly, actions) {
  if (fs.existsSync(targetDir)) {
    actions.push({ item: targetDir, status: 'ready' });
    return;
  }
  if (!fs.existsSync(sourceDir)) {
    actions.push({ item: targetDir, status: 'missing_in_main', detail: sourceDir });
    return;
  }
  if (checkOnly) {
    actions.push({ item: targetDir, status: 'would_link', detail: sourceDir });
    return;
  }
  fs.mkdirSync(path.dirname(targetDir), { recursive: true });
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(sourceDir, targetDir, linkType);
  actions.push({ item: targetDir, status: 'linked', detail: sourceDir });
}

function ensureCopiedFile(sourceFile, targetFile, fallbackContent, checkOnly, actions) {
  if (fs.existsSync(targetFile)) {
    actions.push({ item: targetFile, status: 'ready' });
    return;
  }
  const hasSource = sourceFile && fs.existsSync(sourceFile);
  if (!hasSource && fallbackContent == null) {
    actions.push({ item: targetFile, status: 'missing_in_main' });
    return;
  }
  if (checkOnly) {
    actions.push({ item: targetFile, status: hasSource ? 'would_copy' : 'would_seed' });
    return;
  }
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  if (hasSource) {
    fs.copyFileSync(sourceFile, targetFile);
    actions.push({ item: targetFile, status: 'copied' });
  } else {
    fs.writeFileSync(targetFile, fallbackContent, 'utf8');
    actions.push({ item: targetFile, status: 'seeded' });
  }
}

function initWorktree(options = {}) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const checkOnly = Boolean(options.checkOnly);
  const worktreeRoot = options.worktreeRoot ? path.resolve(options.worktreeRoot) : resolveWorktreeRoot(cwd);
  const mainRepoRoot = options.mainRepoRoot ? path.resolve(options.mainRepoRoot) : resolveMainRepoRoot(worktreeRoot);
  const isMainRepo = worktreeRoot.toLowerCase() === mainRepoRoot.toLowerCase();
  const actions = [];

  if (!isMainRepo) {
    ensureJunctionOrSymlink(
      path.join(mainRepoRoot, 'node_modules'),
      path.join(worktreeRoot, 'node_modules'),
      checkOnly,
      actions
    );
    ensureJunctionOrSymlink(
      path.join(mainRepoRoot, 'venv'),
      path.join(worktreeRoot, 'venv'),
      checkOnly,
      actions
    );
    ensureJunctionOrSymlink(
      path.join(mainRepoRoot, 'server', 'data', 'models'),
      path.join(worktreeRoot, 'server', 'data', 'models'),
      checkOnly,
      actions
    );
    ensureCopiedFile(
      path.join(mainRepoRoot, '.env'),
      path.join(worktreeRoot, '.env'),
      null,
      checkOnly,
      actions
    );
  }

  ensureCopiedFile(
    isMainRepo ? null : path.join(mainRepoRoot, 'data', 'holidays.json'),
    path.join(worktreeRoot, 'data', 'holidays.json'),
    DEFAULT_MINIMAL_HOLIDAYS,
    checkOnly,
    actions
  );

  const hooks = options.skipGitCheck ? { configured: '.githooks', active: true } : inspectHooksStatus(worktreeRoot);
  return {
    worktreeRoot,
    mainRepoRoot,
    isMainRepo,
    checkOnly,
    hooks,
    actions,
  };
}

if (require.main === module) {
  const checkOnly = process.argv.includes('--check') || process.argv.includes('--dry-run');
  const report = initWorktree({ cwd: process.cwd(), checkOnly });
  console.log(`[worktree:init] 目录=${report.worktreeRoot} (${report.isMainRepo ? '主仓库' : '独立工作树'})`);
  for (const a of report.actions) {
    const rel = path.relative(report.worktreeRoot, a.item).replace(/\\/g, '/');
    console.log(`  - ${rel}: ${a.status}`);
  }
  console.log(`  - git hooksPath: ${report.hooks.configured || '(未配置)'} (${report.hooks.active ? '已启用 .githooks' : '未启用，可由整合负责人在主仓执行 npm.cmd run setup:hooks'})`);
  const pending = report.actions.filter((a) => a.status.startsWith('would_') || a.status === 'missing_in_main');
  if (checkOnly && pending.some((a) => a.status.startsWith('would_'))) {
    process.exit(1);
  }
}

module.exports = {
  initWorktree,
  resolveMainRepoRoot,
  resolveWorktreeRoot,
};

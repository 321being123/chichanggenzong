#!/usr/bin/env node
'use strict';

/**
 * 轻量变异测试自检脚本（Mutation Testing Self-Check）
 *
 * 目的：在隔离/干净工作树中按顺序注入典型生产故障（调度空排、路由改错、前端脚本清空、
 * 错误提示移除、缓存漏失效、金融单位二次除一亿、净值漏算转账），验证对应业务专项是否
 * 真正能独立报错（killed），并在每次运行后逐字节恢复源文件且校验 SHA-256 一致。
 *
 * 用法：
 *   npm.cmd run test:mutation              # 运行全部变异自检（约 5-10 秒）
 *   npm.cmd run test:mutation -- --list    # 仅列出变异清单
 *   npm.cmd run test:mutation -- --dry-run # 仅校验所有变异锚点唯一匹配，不改文件
 *   npm.cmd run test:mutation -- --only=T01_sync_schedule_slots_empty,T04_admin_courses_wrong_path
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');

const MUTANTS = Object.freeze([
  {
    id: 'T01_sync_schedule_slots_empty',
    suite: 'T01',
    testFile: 'server/test/suite-t01-scheduler-conflicts.test.js',
    targetFile: 'server/services/jobScheduleSlots.js',
    description: '让后台调度主函数 syncScheduleSlots 直接返回空计划数组',
    mode: 'replace',
    find: 'async function syncScheduleSlots(now = new Date()) {',
    replace: 'async function syncScheduleSlots(now = new Date()) { return { ok: true, count: 0, slots: [], conflicts: [] };',
  },
  {
    id: 'T04_admin_courses_wrong_path',
    suite: 'T04',
    testFile: 'server/test/suite-t04-core-business-e2e.test.js',
    targetFile: 'server/routes/adminCourses.js',
    description: '把在线课程创建接口 POST / 改成错误路径（测试前置 401 假通过漏洞）',
    mode: 'replace',
    find: "router.post('/', requireAnyPermission(['course.admin_all', 'course.manage'])",
    replace: "router.post('/__mutated_wrong_path__', requireAnyPermission(['course.admin_all', 'course.manage'])",
  },
  {
    id: 'T07_stock_selection_view_empty',
    suite: 'T07',
    testFile: 'server/test/suite-t07-frontend-concurrency-recovery.test.js',
    targetFile: 'public/js/stock-selection.js',
    description: '清空整个选股页面 JS 文件',
    mode: 'empty',
  },
  {
    id: 'T07_stock_selection_api_empty',
    suite: 'T07',
    testFile: 'server/test/suite-t07-frontend-concurrency-recovery.test.js',
    targetFile: 'public/js/api/stock-selection-api.js',
    description: '清空整个选股 API 客户端 JS 文件',
    mode: 'empty',
  },
  {
    id: 'T07_security_hub_drop_error_fn',
    suite: 'T07',
    testFile: 'server/test/suite-t07-frontend-concurrency-recovery.test.js',
    targetFile: 'public/js/security-hub.js',
    description: '移除证券全景错误提示函数 window.securityHubShowHubError 导出',
    mode: 'replace',
    find: 'window.securityHubShowHubError = securityHubShowHubError;',
    replace: '// mutated: removed window.securityHubShowHubError',
  },
  {
    id: 'T03_cache_skip_invalidation',
    suite: 'T03',
    testFile: 'server/test/suite-t03-cache-consistency-capacity.test.js',
    targetFile: 'server/db/publicReadCache.js',
    description: '让公共缓存 handleLocalInvalidation 直接返回 0 不再清理旧条目',
    mode: 'replace',
    find: 'handleLocalInvalidation(datasetKeys = [], meta = {}) {',
    replace: 'handleLocalInvalidation(datasetKeys = [], meta = {}) { return 0;',
  },
  {
    id: 'T05_yuan_to_yi_double_div',
    suite: 'T05',
    testFile: 'server/test/suite-t05-financial-units-precision.test.js',
    targetFile: 'server/services/convertibleBondAnalysisCore.js',
    description: '让原始元转亿元函数多除一次一亿（量纲灾难变异）',
    mode: 'replace',
    find: 'return number == null ? null : number / 100000000;',
    replace: 'return number == null ? null : number / 100000000 / 100000000;',
  },
  {
    id: 'T05_nav_chain_ignore_transfer',
    suite: 'T05',
    testFile: 'server/test/suite-t05-financial-units-precision.test.js',
    targetFile: 'public/shared/nav-math.js',
    description: '让净值连乘公式 chainNav 漏算外部资金流 pcf',
    mode: 'replace',
    find: 'var base = (prevTotal || 0) + (pcf || 0);',
    replace: 'var base = (prevTotal || 0);',
  },
]);

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function parseArgs(argv) {
  const opts = { list: false, dryRun: false, json: false, only: null, timeoutMs: 30000 };
  for (const arg of argv) {
    if (arg === '--list') opts.list = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--json') opts.json = true;
    else if (arg.startsWith('--only=')) {
      opts.only = arg.slice('--only='.length).split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg.startsWith('--timeout-ms=')) {
      opts.timeoutMs = Math.max(Number(arg.slice('--timeout-ms='.length)) || 30000, 1000);
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return opts;
}

function buildMutatedContent(originalText, mutant) {
  if (mutant.mode === 'empty') {
    return '// mutated: emptied by mutationCheck\n';
  }
  const occurrences = originalText.split(mutant.find).length - 1;
  if (occurrences !== 1) {
    throw new Error(`变异锚点匹配次数必须恰好为 1，实际=${occurrences}: ${mutant.id} (${mutant.targetFile})`);
  }
  return originalText.replace(mutant.find, mutant.replace);
}

let activeRestore = null;
function restoreSyncIfNeeded() {
  if (typeof activeRestore === 'function') {
    const fn = activeRestore;
    activeRestore = null;
    fn();
  }
}

process.on('exit', restoreSyncIfNeeded);
process.on('SIGINT', () => { restoreSyncIfNeeded(); process.exit(130); });
process.on('SIGTERM', () => { restoreSyncIfNeeded(); process.exit(143); });

function runTestFile(testFile, timeoutMs) {
  const abs = path.join(ROOT, testFile);
  const res = spawnSync(process.execPath, [abs], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: timeoutMs,
    env: { ...process.env, STRICT_KNOWN_DEFECTS: '1' },
  });
  return {
    status: res.status,
    signal: res.signal,
    timedOut: Boolean(res.error && res.error.code === 'ETIMEDOUT'),
    summaryLine: String((res.stdout || '') + '\n' + (res.stderr || ''))
      .split(/\r?\n/)
      .filter((l) => /Error:|✗|PASS /.test(l))
      .slice(0, 2)
      .join(' | '),
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const selected = opts.only
    ? MUTANTS.filter((m) => opts.only.includes(m.id) || opts.only.includes(m.suite))
    : MUTANTS;
  if (selected.length === 0) {
    throw new Error('未匹配到任何变异规则');
  }
  if (opts.list) {
    console.log(JSON.stringify(selected.map((m) => ({
      id: m.id, suite: m.suite, targetFile: m.targetFile, description: m.description,
    })), null, 2));
    return;
  }

  // 预校验所有锚点唯一性
  for (const mutant of selected) {
    const abs = path.join(ROOT, mutant.targetFile);
    if (!fs.existsSync(abs)) throw new Error(`目标文件不存在: ${mutant.targetFile}`);
    const orig = fs.readFileSync(abs, 'utf8');
    buildMutatedContent(orig, mutant);
  }
  if (opts.dryRun) {
    console.log(JSON.stringify({ ok: true, mode: 'dry-run', checkedMutants: selected.length }, null, 2));
    return;
  }

  const results = [];
  for (const mutant of selected) {
    const targetAbs = path.join(ROOT, mutant.targetFile);
    const originalBuf = fs.readFileSync(targetAbs);
    const originalHash = sha256(originalBuf);
    const mutatedText = buildMutatedContent(originalBuf.toString('utf8'), mutant);
    const restore = () => {
      fs.writeFileSync(targetAbs, originalBuf);
      const afterHash = sha256(fs.readFileSync(targetAbs));
      if (afterHash !== originalHash) {
        throw new Error(`严重错误：源文件恢复校验失败 ${mutant.targetFile}`);
      }
    };
    activeRestore = restore;
    let outcome;
    try {
      fs.writeFileSync(targetAbs, mutatedText, 'utf8');
      outcome = runTestFile(mutant.testFile, opts.timeoutMs);
    } finally {
      restore();
      activeRestore = null;
    }

    const killed = outcome.status !== 0 && !outcome.timedOut;
    results.push({
      id: mutant.id,
      suite: mutant.suite,
      targetFile: mutant.targetFile,
      description: mutant.description,
      killed,
      exitCode: outcome.status,
      timedOut: outcome.timedOut,
      detail: outcome.summaryLine,
    });
  }

  const killedCount = results.filter((r) => r.killed).length;
  const survived = results.filter((r) => !r.killed);
  const report = {
    ok: survived.length === 0,
    total: results.length,
    killed: killedCount,
    survived: survived.length,
    killRatePct: Math.round((killedCount / results.length) * 10000) / 100,
    results,
  };

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`\n【变异测试自检报告】检出 ${killedCount}/${results.length} (${report.killRatePct}%)`);
    for (const r of results) {
      console.log(`  ${r.killed ? '✅ KILLED' : '🔴 SURVIVED'} [${r.suite}] ${r.id}: ${r.description}`);
    }
  }
  if (!report.ok) process.exitCode = 1;
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    restoreSyncIfNeeded();
    console.error('[mutationCheck] 失败:', err.message);
    process.exit(1);
  }
}

module.exports = { MUTANTS, buildMutatedContent };

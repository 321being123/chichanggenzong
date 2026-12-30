#!/usr/bin/env node
'use strict';

/**
 * 轻量变异测试自检脚本（Mutation Testing Self-Check，F-01 修复版）
 *
 * 核心可信度保障：
 *  1. 全程在临时隔离 detached git worktree 中执行（不修改开发者当前工作树任何源文件）；
 *  2. 所有测试一律经受控入口 server/test/run-one.js 执行（严禁裸 node 启动绕过隔离保护触发 exit=2 假检出）；
 *  3. 注入前必须先跑一遍未变异基线，确认原测试 exit=0 通过；
 *  4. 只有 exit=1 且含真实业务断言失败特征（不含受控入口拒绝/超时/环境异常）才计为 killed；
 *  5. 内置无害注释对照变异（CONTROL_harmless_comment）：若对照被误判 killed，整轮自检直接失败！
 *
 * 用法：
 *   npm.cmd run test:mutation              # 运行全部变异 + 无害对照自检
 *   npm.cmd run test:mutation -- --list    # 仅列出变异清单
 *   npm.cmd run test:mutation -- --dry-run # 仅校验锚点唯一匹配
 *   npm.cmd run test:mutation -- --only=T01_sync_schedule_slots_empty
 *   npm.cmd run test:mutation -- --json
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');

const CONTROL_MUTANT = Object.freeze({
  id: 'CONTROL_harmless_comment',
  suite: 'T01',
  isControl: true,
  testFile: 'server/test/suite-t01-scheduler-conflicts.test.js',
  targetFile: 'server/services/jobScheduleSlots.js',
  description: '对照：仅给调度主函数增加一条无害注释（预期必须存活 exit=0，防假检出）',
  mode: 'replace',
  find: 'async function syncScheduleSlots(now = new Date()) {',
  replace: 'async function syncScheduleSlots(now = new Date()) { /* harmless control comment */',
});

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
    id: 'T04_admin_courses_force_500',
    suite: 'T04',
    testFile: 'server/test/suite-t04-core-business-e2e.test.js',
    targetFile: 'server/routes/adminCourses.js',
    description: '保留建课接口但执行后直接返回 HTTP 500',
    mode: 'replace',
    find: 'const result = await adminCourseService.createCourse(req.authUser, req.body || {}, { requestId: req.requestId });',
    replace: "return res.status(500).json({ error: 'mutated_500' }); const result = await adminCourseService.createCourse(req.authUser, req.body || {}, { requestId: req.requestId });",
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
    id: 'T07_stock_selection_api_wrong_url',
    suite: 'T07',
    testFile: 'server/test/suite-t07-frontend-concurrency-recovery.test.js',
    targetFile: 'public/js/api/stock-selection-api.js',
    description: '保留选股 API 函数但请求错误的 /screen_wrong 地址',
    mode: 'replace',
    find: "base('/screen')",
    replace: "base('/screen_wrong')",
  },
  {
    id: 'T07_stock_selection_render_noop',
    suite: 'T07',
    testFile: 'server/test/suite-t07-frontend-concurrency-recovery.test.js',
    targetFile: 'public/js/stock-selection.js',
    description: '保留选股候选列表渲染函数但直接返回不渲染',
    mode: 'replace',
    find: 'function ssRenderCandidates(state) {',
    replace: 'function ssRenderCandidates(state) { return;',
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
    id: 'T03_bond_list_skip_bump_revision',
    suite: 'T03',
    testFile: 'server/test/suite-t03-cache-consistency-capacity.test.js',
    targetFile: 'server/services/convertibleBondListService.js',
    description: '删除可转债列表写入后的版本推进调用 bumpRevision',
    mode: 'replace',
    find: 'await datasetRevisionRepository.bumpRevision(DATASET_REVISION_KEYS.BOND_LIST_DAILY, { dataAsOf: date }, client).catch(() => {});',
    replace: '// mutated: removed bumpRevision',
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
  {
    id: 'T06_redemption_save_doc_throw',
    suite: 'T06',
    testFile: 'server/test/suite-t06-history-incremental-mixed.test.js',
    targetFile: 'server/services/convertibleBondRedemptionSync.js',
    description: '让强赎公告真实保存函数 saveDocument 吞掉异常返回 null',
    mode: 'replace',
    find: 'const documentId = await saveDocument(client, item, parsed, sourceId, rawRecordId);',
    replace: 'const documentId = null; // mutated: skipped saveDocument',
  },
]);

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function parseArgs(argv) {
  const opts = { list: false, dryRun: false, json: false, only: null, includeControl: true, timeoutMs: 45000 };
  for (const arg of argv) {
    if (arg === '--list') opts.list = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--no-control') opts.includeControl = false;
    else if (arg.startsWith('--only=')) {
      opts.only = arg.slice('--only='.length).split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg.startsWith('--timeout-ms=')) {
      opts.timeoutMs = Math.max(Number(arg.slice('--timeout-ms='.length)) || 45000, 5000);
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

/**
 * 严格判定测试执行结果类别（严禁把 exit=2 入口拒绝、超时或环境异常误算为 killed）：
 *  - passed: exit === 0
 *  - entry_rejected: exit === 2 或命中受控入口拒绝文案
 *  - timeout: ETIMEDOUT
 *  - killed: exit === 1 且含明确业务断言/用例失败特征
 *  - infra_error: 其他异常退出
 */
function classifyRunOutcome({ status, timedOut, output }) {
  const text = String(output || '');
  if (timedOut) return 'timeout';
  if (status === 2 || /必须经受控入口运行|绕过隔离测试库/.test(text)) return 'entry_rejected';
  if (status === 0) return 'survived';
  const hasAssertionFailure = /AssertionError|ERR_ASSERTION|✗\s+T\d{2}\/|存在\s+\d+\s+个未预期失败场景|Error:\s+T\d{2}（/.test(text);
  if (status === 1 && hasAssertionFailure) return 'killed';
  return 'infra_error';
}

function runViaControlledRunner(worktreeDir, testFile, timeoutMs) {
  const runnerPath = path.join(worktreeDir, 'server', 'test', 'run-one.js');
  const res = spawnSync(process.execPath, [runnerPath, testFile], {
    cwd: worktreeDir,
    encoding: 'utf8',
    timeout: timeoutMs,
    env: { ...process.env, STRICT_KNOWN_DEFECTS: '1' },
  });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  const timedOut = Boolean(res.error && res.error.code === 'ETIMEDOUT');
  const verdict = classifyRunOutcome({ status: res.status, timedOut, output: combined });
  const summaryLine = combined
    .split(/\r?\n/)
    .filter((l) => /Error:|AssertionError|✗|PASS |必须经受控入口/.test(l))
    .slice(0, 2)
    .join(' | ');
  return { status: res.status, timedOut, verdict, summaryLine };
}

function linkDir(target, linkPath) {
  if (!fs.existsSync(target) || fs.existsSync(linkPath)) return;
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

function createIsolatedWorktree() {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-mut-'));
  const wtDir = path.join(tmpBase, 'repo');
  const addRes = spawnSync('git', ['worktree', 'add', '--detach', wtDir, 'HEAD'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  if (addRes.status !== 0) {
    fs.rmSync(tmpBase, { recursive: true, force: true });
    throw new Error(`创建隔离变异工作树失败: ${addRes.stderr || addRes.stdout}`);
  }
  // 将当前工作树中尚未提交的改动（如本脚本或刚修改的测试文件）同步进隔离工作树，确保测的是当前代码
  const statusRes = spawnSync('git', ['diff', '--name-only'], { cwd: ROOT, encoding: 'utf8' });
  const dirtyFiles = String(statusRes.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  for (const rel of dirtyFiles) {
    const src = path.join(ROOT, rel);
    const dst = path.join(wtDir, rel);
    if (fs.existsSync(src)) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
  }
  // 复用依赖联接与最小配置（零修改源工作树）
  linkDir(path.join(ROOT, 'node_modules'), path.join(wtDir, 'node_modules'));
  linkDir(path.join(ROOT, 'venv'), path.join(wtDir, 'venv'));
  linkDir(path.join(ROOT, 'server', 'data', 'models'), path.join(wtDir, 'server', 'data', 'models'));
  for (const cfg of ['.env', path.join('data', 'holidays.json')]) {
    const src = path.join(ROOT, cfg);
    const dst = path.join(wtDir, cfg);
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
  }
  return { tmpBase, wtDir };
}

function removeIsolatedWorktree(ctx) {
  if (!ctx) return;
  spawnSync('git', ['worktree', 'remove', '--force', ctx.wtDir], { cwd: ROOT, encoding: 'utf8' });
  fs.rmSync(ctx.tmpBase, { recursive: true, force: true });
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const selected = opts.only
    ? MUTANTS.filter((m) => opts.only.includes(m.id) || opts.only.includes(m.suite))
    : [...MUTANTS];
  if (selected.length === 0) throw new Error('未匹配到任何变异规则');

  if (opts.list) {
    console.log(JSON.stringify([...selected, ...(opts.includeControl ? [CONTROL_MUTANT] : [])].map((m) => ({
      id: m.id, suite: m.suite, isControl: Boolean(m.isControl), targetFile: m.targetFile, description: m.description,
    })), null, 2));
    return;
  }

  // 预校验所有锚点唯一性
  const allToCheck = [...(opts.includeControl ? [CONTROL_MUTANT] : []), ...selected];
  for (const mutant of allToCheck) {
    const abs = path.join(ROOT, mutant.targetFile);
    if (!fs.existsSync(abs)) throw new Error(`目标文件不存在: ${mutant.targetFile}`);
    const orig = fs.readFileSync(abs, 'utf8');
    buildMutatedContent(orig, mutant);
  }
  if (opts.dryRun) {
    console.log(JSON.stringify({ ok: true, mode: 'dry-run', checkedMutants: allToCheck.length }, null, 2));
    return;
  }

  // 简单文件锁防止并发变异运行争抢隔离资源
  const lockPath = path.join(os.tmpdir(), 'portfolio-mutation-check.lock');
  let lockFd = null;
  try {
    lockFd = fs.openSync(lockPath, 'wx');
    fs.writeFileSync(lockFd, `${process.pid}\n${new Date().toISOString()}\n`);
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      throw new Error(`已有变异自检进程正在运行（锁文件: ${lockPath}），如确认残留请手动删除后重试`);
    }
    throw err;
  }

  let wtCtx = null;
  try {
    wtCtx = createIsolatedWorktree();
    const { wtDir } = wtCtx;

    // 1. 基线校验：确认每个目标测试文件在未变异状态下均通过（exit=0）
    const uniqueTestFiles = [...new Set(allToCheck.map((m) => m.testFile))];
    const baselineFailures = [];
    for (const tf of uniqueTestFiles) {
      const baseRes = runViaControlledRunner(wtDir, tf, opts.timeoutMs);
      if (baseRes.verdict !== 'survived' || baseRes.status !== 0) {
        baselineFailures.push({ testFile: tf, status: baseRes.status, verdict: baseRes.verdict, detail: baseRes.summaryLine });
      }
    }
    if (baselineFailures.length > 0) {
      throw new Error(`基线未通过，中止变异自检: ${JSON.stringify(baselineFailures)}`);
    }

    // 2. 在隔离工作树内逐个运行变异（含无害对照）
    const results = [];
    for (const mutant of allToCheck) {
      const targetAbs = path.join(wtDir, mutant.targetFile);
      const originalBuf = fs.readFileSync(targetAbs);
      const originalHash = sha256(originalBuf);
      const mutatedText = buildMutatedContent(originalBuf.toString('utf8'), mutant);
      let outcome;
      try {
        fs.writeFileSync(targetAbs, mutatedText, 'utf8');
        outcome = runViaControlledRunner(wtDir, mutant.testFile, opts.timeoutMs);
      } finally {
        fs.writeFileSync(targetAbs, originalBuf);
        if (sha256(fs.readFileSync(targetAbs)) !== originalHash) {
          throw new Error(`隔离工作树源文件恢复校验失败: ${mutant.targetFile}`);
        }
      }
      results.push({
        id: mutant.id,
        suite: mutant.suite,
        isControl: Boolean(mutant.isControl),
        targetFile: mutant.targetFile,
        description: mutant.description,
        verdict: outcome.verdict,
        killed: outcome.verdict === 'killed',
        exitCode: outcome.status,
        timedOut: outcome.timedOut,
        detail: outcome.summaryLine,
      });
    }

    const controlResults = results.filter((r) => r.isControl);
    const mutantResults = results.filter((r) => !r.isControl);
    const controlFalsePositives = controlResults.filter((r) => r.verdict !== 'survived');
    const killedCount = mutantResults.filter((r) => r.verdict === 'killed').length;
    const survivedCount = mutantResults.filter((r) => r.verdict === 'survived').length;
    const entryRejectedCount = results.filter((r) => r.verdict === 'entry_rejected').length;
    const infraErrorCount = results.filter((r) => r.verdict === 'infra_error' || r.verdict === 'timeout').length;
    const report = {
      ok: controlFalsePositives.length === 0
        && killedCount === mutantResults.length
        && entryRejectedCount === 0
        && infraErrorCount === 0,
      runner: 'server/test/run-one.js',
      isolatedWorktree: true,
      total: mutantResults.length,
      killed: killedCount,
      survived: survivedCount,
      entryRejected: entryRejectedCount,
      infraErrors: infraErrorCount,
      controlChecked: controlResults.length,
      controlFalsePositives: controlFalsePositives.length,
      killRatePct: mutantResults.length ? Math.round((killedCount / mutantResults.length) * 10000) / 100 : 0,
      results,
    };

    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`\n【变异测试自检报告（隔离工作树 + run-one.js 受控入口）】真实检出 ${killedCount}/${mutantResults.length} (${report.killRatePct}%) · 对照误报 ${controlFalsePositives.length} · 入口拒绝 ${entryRejectedCount} · 环境/超时异常 ${infraErrorCount}`);
      for (const r of results) {
        const icon = r.isControl
          ? (r.verdict === 'survived' ? '✅ CONTROL_OK' : '🔴 CONTROL_FALSE_POS')
          : (r.verdict === 'killed' ? '✅ KILLED' : `🔴 ${r.verdict.toUpperCase()}`);
        console.log(`  ${icon} [${r.suite}] ${r.id} (exit=${r.exitCode}): ${r.description}`);
      }
    }
    if (!report.ok) process.exitCode = 1;
  } finally {
    removeIsolatedWorktree(wtCtx);
    if (lockFd !== null) {
      try { fs.closeSync(lockFd); } catch (_) {}
    }
    try { fs.unlinkSync(lockPath); } catch (_) {}
  }
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error('[mutationCheck] 失败:', err.message);
    process.exit(1);
  }
}

module.exports = { MUTANTS, CONTROL_MUTANT, buildMutatedContent, classifyRunOutcome };

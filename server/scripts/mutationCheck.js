#!/usr/bin/env node
'use strict';

/**
 * 轻量变异测试自检脚本（Mutation Testing Self-Check，F-01 三轮加固版）
 *
 * 核心可信度保障：
 *  1. 全程在临时隔离 detached git worktree 中执行（不修改开发者当前工作树任何源文件）；
 *  2. 完整同步当前工作树全部改动（staged + unstaged + untracked + deletion），
 *     并在运行前强制核对原工作树与隔离工作树的代码指纹完全一致；
 *  3. 所有测试一律经受控入口 server/test/run-one.js 执行（严禁裸 node 触发 exit=2 假检出）；
 *  4. 注入前必须先跑一遍未变异基线，确认原测试 exit=0 通过；
 *  5. 严格按 [COVERAGE] 中的 expectedScenario 失败判定 killed，无关 ENOENT/其他场景异常计 unexpected_failure；
 *  6. 内置无害注释对照变异（CONTROL_harmless_comment）：若对照被误判 killed，整轮自检直接失败！
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const FINGERPRINT_PATHS = ['server', 'public', 'deploy', 'package.json'];

const CONTROL_MUTANT = Object.freeze({
  id: 'CONTROL_harmless_comment',
  suite: 'T01',
  isControl: true,
  expectedScenario: null,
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
    expectedScenario: 'all_jobs_normal_trading_day_no_unregistered_collisions',
    expectedErrorPattern: '不得返回空计划数组',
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
    expectedScenario: 'online_course_real_route_auth_guard',
    expectedErrorPattern: '必须真实注册 POST /',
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
    expectedScenario: 'online_course_real_route_auth_guard',
    expectedErrorPattern: 'POST /api/admin/courses 必须返回 HTTP 201，实得 500 \\(mutated_500\\)',
    testFile: 'server/test/suite-t04-core-business-e2e.test.js',
    targetFile: 'server/routes/adminCourses.js',
    description: '保留建课接口但执行后直接返回 HTTP 500',
    mode: 'replace',
    find: 'const result = await adminCourseService.createCourse(req.authUser, req.body || {}, { requestId: req.requestId });',
    replace: "return res.status(500).json({ error: 'mutated_500' }); const result = await adminCourseService.createCourse(req.authUser, req.body || {}, { requestId: req.requestId });",
  },
  {
    id: 'T04_admin_courses_mw_500',
    suite: 'T04',
    expectedScenario: 'online_course_real_route_auth_guard',
    expectedErrorPattern: 'POST /api/admin/courses 必须返回 HTTP 201，实得 500 \\(mw_500\\)',
    testFile: 'server/test/suite-t04-core-business-e2e.test.js',
    targetFile: 'server/routes/adminCourses.js',
    description: '在建课路由前置 router.use 中间件中让已授权请求返回 HTTP 500',
    mode: 'replace',
    find: 'router.use(requireLogin, (req, res, next) => {\r\n  setPrivateNoStore(res);\r\n  next();',
    replace: "router.use(requireLogin, (req, res, next) => {\r\n  if (req.method === 'POST' && req.path === '/') return res.status(500).json({ error: 'mw_500' });\r\n  setPrivateNoStore(res);\r\n  next();",
  },
  {
    id: 'T07_stock_selection_view_empty',
    suite: 'T07',
    expectedScenario: 'real_stock_selection_scripts_boot_cleanly',
    expectedErrorPattern: '必须导出 StockSelectionView',
    testFile: 'server/test/suite-t07-frontend-concurrency-recovery.test.js',
    targetFile: 'public/js/stock-selection.js',
    description: '清空整个选股页面 JS 文件',
    mode: 'empty',
  },
  {
    id: 'T07_stock_selection_api_empty',
    suite: 'T07',
    expectedScenario: 'real_stock_selection_scripts_boot_cleanly',
    expectedErrorPattern: '必须导出 StockSelectionApi',
    testFile: 'server/test/suite-t07-frontend-concurrency-recovery.test.js',
    targetFile: 'public/js/api/stock-selection-api.js',
    description: '清空整个选股 API 客户端 JS 文件',
    mode: 'empty',
  },
  {
    id: 'T07_stock_selection_api_wrong_url',
    suite: 'T07',
    expectedScenario: 'real_stock_selection_scripts_boot_cleanly',
    expectedErrorPattern: 'screen\\(\\) 请求路径错误',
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
    expectedScenario: 'real_stock_selection_scripts_boot_cleanly',
    expectedErrorPattern: 'renderCandidates\\(\\) 必须真实渲染',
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
    expectedScenario: 'real_security_hub_scripts_boot_and_error_settled',
    expectedErrorPattern: '必须导出 securityHubShowHubError',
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
    expectedScenario: 'data_mutation_invalidates_bound_namespace',
    expectedErrorPattern: '0 !== 1',
    testFile: 'server/test/suite-t03-cache-consistency-capacity.test.js',
    targetFile: 'server/db/publicReadCache.js',
    description: '让公共缓存 handleLocalInvalidation 直接返回 0 不再清理旧条目',
    mode: 'replace',
    find: 'handleLocalInvalidation(datasetKeys = [], meta = {}) {',
    replace: 'handleLocalInvalidation(datasetKeys = [], meta = {}) { return 0;',
  },
  {
    id: 'T03_bond_list_skip_insert',
    suite: 'T03',
    expectedScenario: 'same_day_equal_row_correction_detected_by_version',
    expectedErrorPattern: '必须实际写入 1 条每日指标',
    testFile: 'server/test/suite-t03-cache-consistency-capacity.test.js',
    targetFile: 'server/services/convertibleBondListService.js',
    description: '跳过可转债每日指标实际 INSERT 但保留版本推进与缓存失效',
    mode: 'replace',
    find: 'await repository.insert_analytics_convertible_bond_list_metrics_daily([',
    replace: 'if (false) await repository.insert_analytics_convertible_bond_list_metrics_daily([',
  },
  {
    id: 'T03_bond_list_skip_bump_revision',
    suite: 'T03',
    expectedScenario: 'same_day_equal_row_correction_detected_by_version',
    expectedErrorPattern: '必须实际执行 bumpRevision 版本推进',
    testFile: 'server/test/suite-t03-cache-consistency-capacity.test.js',
    targetFile: 'server/services/convertibleBondListService.js',
    description: '删除可转债列表写入后的版本推进调用 bumpRevision',
    mode: 'replace',
    find: 'await datasetRevisionRepository.bumpRevision(DATASET_REVISION_KEYS.BOND_LIST_DAILY, { dataAsOf: date }, client).catch(() => {});',
    replace: '// mutated: removed bumpRevision',
  },
  {
    id: 'T03_bond_list_bump_without_tx',
    suite: 'T03',
    expectedScenario: 'same_day_equal_row_correction_detected_by_version',
    expectedErrorPattern: 'bumpRevision 必须复用同一事务 client 连接',
    testFile: 'server/test/suite-t03-cache-consistency-capacity.test.js',
    targetFile: 'server/services/convertibleBondListService.js',
    description: '版本推进不再传入当前事务 client 连接',
    mode: 'replace',
    find: 'await datasetRevisionRepository.bumpRevision(DATASET_REVISION_KEYS.BOND_LIST_DAILY, { dataAsOf: date }, client).catch(() => {});',
    replace: 'await datasetRevisionRepository.bumpRevision(DATASET_REVISION_KEYS.BOND_LIST_DAILY, { dataAsOf: date }).catch(() => {});',
  },
  {
    id: 'T05_yuan_to_yi_double_div',
    suite: 'T05',
    expectedScenario: 'bond_analysis_yuan_to_yi_real_converter',
    expectedErrorPattern: '实际=.*预期=3\\.906403346',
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
    expectedScenario: 'identity_external_transfer_zero_fake_return',
    expectedErrorPattern: '实际=.*预期=1\\.25',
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
    expectedScenario: 'mixed_history_today_retry_idempotency_and_persistence',
    expectedErrorPattern: '强赎事件 document_id 不符',
    testFile: 'server/test/suite-t06-history-incremental-mixed.test.js',
    targetFile: 'server/services/convertibleBondRedemptionSync.js',
    description: '让强赎公告真实保存函数 saveDocument 被跳过',
    mode: 'replace',
    find: 'const documentId = await saveDocument(client, item, parsed, sourceId, rawRecordId);',
    replace: 'const documentId = null; // mutated: skipped saveDocument',
  },
  {
    id: 'T03_bond_list_insert_wrong_instrument',
    suite: 'T03',
    expectedScenario: 'same_day_equal_row_correction_detected_by_version',
    expectedErrorPattern: '写入字段 instrument_id 不符',
    testFile: 'server/test/suite-t03-cache-consistency-capacity.test.js',
    targetFile: 'server/services/convertibleBondListService.js',
    description: '每日指标 INSERT 写入错误的 instrument_id',
    mode: 'replace',
    find: 'await repository.insert_analytics_convertible_bond_list_metrics_daily([metric.trade_date, metric.instrument_id,',
    replace: 'await repository.insert_analytics_convertible_bond_list_metrics_daily([metric.trade_date, 999999,',
  },
  {
    id: 'T03_bond_list_insert_without_tx',
    suite: 'T03',
    expectedScenario: 'same_day_equal_row_correction_detected_by_version',
    expectedErrorPattern: '每日指标 INSERT 必须使用当前事务 client 连接',
    testFile: 'server/test/suite-t03-cache-consistency-capacity.test.js',
    targetFile: 'server/services/convertibleBondListService.js',
    description: '每日指标 INSERT 脱离事务连接直接走 pool.query',
    mode: 'replace',
    find: 'metric.data_status, JSON.stringify(metric.diagnostics)], client);',
    replace: 'metric.data_status, JSON.stringify(metric.diagnostics)]);',
  },
  {
    id: 'T06_redemption_skip_call_event_insert',
    suite: 'T06',
    expectedScenario: 'mixed_history_today_retry_idempotency_and_persistence',
    expectedErrorPattern: '必须实际写入强赎事件事实表',
    testFile: 'server/test/suite-t06-history-incremental-mixed.test.js',
    targetFile: 'server/services/convertibleBondRedemptionSync.js',
    description: '跳过强赎事件事实表实际 INSERT 写入',
    mode: 'replace',
    find: 'await repository.insert_event_convertible_bond_call_events([',
    replace: 'if (false) await repository.insert_event_convertible_bond_call_events([',
  },
  {
    id: 'T06_redemption_insert_without_tx',
    suite: 'T06',
    expectedScenario: 'mixed_history_today_retry_idempotency_and_persistence',
    expectedErrorPattern: '强赎事件事实表 INSERT 必须使用当前事务 client 连接',
    testFile: 'server/test/suite-t06-history-incremental-mixed.test.js',
    targetFile: 'server/services/convertibleBondRedemptionSync.js',
    description: '强赎事件事实表 INSERT 脱离事务连接',
    mode: 'replace',
    find: 'PARSER_VERSION, JSON.stringify(details), raw], client);',
    replace: 'PARSER_VERSION, JSON.stringify(details), raw]);',
  },
  {
    id: 'T06_redemption_invalid_event_type',
    suite: 'T06',
    expectedScenario: 'mixed_history_today_retry_idempotency_and_persistence',
    expectedErrorPattern: '强赎事件 event_type 不符',
    testFile: 'server/test/suite-t06-history-incremental-mixed.test.js',
    targetFile: 'server/services/convertibleBondRedemptionSync.js',
    description: '强赎事件写入无效的 event_type',
    mode: 'replace',
    find: 'await repository.insert_event_convertible_bond_call_events([instrumentId, eventType,',
    replace: "await repository.insert_event_convertible_bond_call_events([instrumentId, 'invalid_type',",
  },
  {
    id: 'T03_bond_list_wrong_double_low',
    suite: 'T03',
    expectedScenario: 'same_day_equal_row_correction_detected_by_version',
    expectedErrorPattern: '写入字段 double_low 不符',
    testFile: 'server/test/suite-t03-cache-consistency-capacity.test.js',
    targetFile: 'server/services/convertibleBondListService.js',
    description: '双低值强行写入 999999',
    mode: 'replace',
    find: 'double_low: bondPrice != null && conversionPremium != null ? bondPrice + conversionPremium * 100 : null,',
    replace: 'double_low: 999999,',
  },
  {
    id: 'T03_bond_list_wrong_formula_version',
    suite: 'T03',
    expectedScenario: 'same_day_equal_row_correction_detected_by_version',
    expectedErrorPattern: '写入字段 formula_version 不符',
    testFile: 'server/test/suite-t03-cache-consistency-capacity.test.js',
    targetFile: 'server/services/convertibleBondListService.js',
    description: '公式版本强行写入 wrong-v0',
    mode: 'replace',
    find: 'await repository.insert_analytics_convertible_bond_list_metrics_daily([metric.trade_date, metric.instrument_id, metric.formula_version,',
    replace: "await repository.insert_analytics_convertible_bond_list_metrics_daily([metric.trade_date, metric.instrument_id, 'wrong-v0',",
  },
  {
    id: 'T06_redemption_wrong_announced_at',
    suite: 'T06',
    expectedScenario: 'mixed_history_today_retry_idempotency_and_persistence',
    expectedErrorPattern: '强赎公告日期 announced_at 不符',
    testFile: 'server/test/suite-t06-history-incremental-mixed.test.js',
    targetFile: 'server/services/convertibleBondRedemptionSync.js',
    description: '强赎公告日期强行写入 1999-12-31',
    mode: 'replace',
    find: 'await repository.insert_event_convertible_bond_call_events([instrumentId, eventType, announcedDate,',
    replace: "await repository.insert_event_convertible_bond_call_events([instrumentId, eventType, '1999-12-31',",
  },
]);

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function normalizeEolForMatch(text, pattern) {
  if (text.includes(pattern)) return { find: pattern, matched: true };
  const lfPat = pattern.replace(/\r\n/g, '\n');
  if (text.includes(lfPat)) return { find: lfPat, matched: true };
  const crlfPat = lfPat.replace(/\n/g, '\r\n');
  if (text.includes(crlfPat)) return { find: crlfPat, matched: true };
  return { find: pattern, matched: false };
}

function buildMutatedContent(originalText, mutant) {
  if (mutant.mode === 'empty') {
    return '// mutated: emptied by mutationCheck\n';
  }
  const norm = normalizeEolForMatch(originalText, mutant.find);
  const occurrences = norm.matched ? originalText.split(norm.find).length - 1 : 0;
  if (occurrences !== 1) {
    throw new Error(`变异锚点匹配次数必须恰好为 1，实际=${occurrences}: ${mutant.id} (${mutant.targetFile})`);
  }
  const repl = norm.find.includes('\r\n') ? mutant.replace.replace(/\r?\n/g, '\r\n') : mutant.replace.replace(/\r\n/g, '\n');
  return originalText.replace(norm.find, repl);
}

function parseCoverageFromOutput(output) {
  const lines = String(output || '').split(/\r?\n/);
  for (const line of lines) {
    const idx = line.indexOf('[COVERAGE] ');
    if (idx === -1) continue;
    try {
      return JSON.parse(line.slice(idx + '[COVERAGE] '.length));
    } catch (_) {
      return null;
    }
  }
  return null;
}

/**
 * 严格判定测试执行结果类别（严禁把 exit=2、超时、ReferenceError、ENOENT 或非预期场景失败误算为 killed）
 */
function classifyRunOutcome({ status, timedOut, output, expectedScenario = null, expectedErrorPattern = null }) {
  const text = String(output || '');
  if (timedOut) return 'timeout';
  if (status === 2 || /必须经受控入口运行|绕过隔离测试库/.test(text)) return 'entry_rejected';
  if (status === 0) return 'survived';
  if (status !== 1) return 'infra_error';

  const cov = parseCoverageFromOutput(text);
  if (cov && Array.isArray(cov.failedScenarios)) {
    const failed = cov.failedScenarios;
    const isInfraErr = failed.some((f) => f && /ENOENT|EACCES|ECONNREFUSED|ETIMEDOUT|SyntaxError|ReferenceError|RangeError/.test(`${f.errorType || ''} ${f.error || ''}`));
    if (isInfraErr) return 'infra_error';
    if (expectedScenario) {
      const targetFail = failed.find((f) => f && f.name === expectedScenario);
      if (!targetFail) return 'unexpected_failure';
      // 仅接受真正的断言失败（AssertionError），拒绝泛化 Error / TypeError 掩盖运行期意外故障
      if (targetFail.errorType !== 'AssertionError') return 'unexpected_failure';
      if (expectedErrorPattern) {
        let re;
        try { re = new RegExp(expectedErrorPattern); } catch (_) { return 'unexpected_failure'; }
        if (!re.test(String(targetFail.error || ''))) return 'unexpected_failure';
      }
      return 'killed';
    }
  }
  if (/ENOENT|EACCES|ECONNREFUSED|ETIMEDOUT|ReferenceError|SyntaxError/.test(text)) return 'infra_error';
  if (/AssertionError|ERR_ASSERTION/.test(text) && !expectedScenario) return 'killed';
  return 'unexpected_failure';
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

function normalizeBytesForFingerprint(buf) {
  // 对文本文件统一 LF 换行，避免 Windows CRLF/LF 差异导致同一提交无法执行变异自检；二进制原样参与哈希
  if (buf.includes(0)) return buf;
  return Buffer.from(buf.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');
}

function computeSourceFingerprint(dir) {
  const listRes = spawnSync('git', ['ls-files', '-co', '--exclude-standard', '-z', '--', ...FINGERPRINT_PATHS], {
    cwd: dir,
    encoding: 'buffer',
  });
  if (listRes.status !== 0) {
    throw new Error(`计算源码指纹失败 (${dir}): ${(listRes.stderr || '').toString('utf8')}`);
  }
  // 仅哈希实际存在于磁盘的文件，消除 staged deletion 在源/隔离工作树 git index 差异带来的假不一致
  const files = listRes.stdout.toString('utf8').split('\0').filter(Boolean)
    .filter((rel) => {
      const abs = path.join(dir, rel);
      return fs.existsSync(abs) && fs.statSync(abs).isFile();
    })
    .sort();
  const h = crypto.createHash('sha256');
  for (const rel of files) {
    h.update(rel);
    h.update('\0');
    h.update(normalizeBytesForFingerprint(fs.readFileSync(path.join(dir, rel))));
    h.update('\0');
  }
  return h.digest('hex');
}

function runViaControlledRunner(worktreeDir, testFile, timeoutMs, expectedScenario = null, expectedErrorPattern = null) {
  const runnerPath = path.join(worktreeDir, 'server', 'test', 'run-one.js');
  const res = spawnSync(process.execPath, [runnerPath, testFile], {
    cwd: worktreeDir,
    encoding: 'utf8',
    timeout: timeoutMs,
    env: { ...process.env, STRICT_KNOWN_DEFECTS: '1' },
  });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  const timedOut = Boolean(res.error && res.error.code === 'ETIMEDOUT');
  const verdict = classifyRunOutcome({ status: res.status, timedOut, output: combined, expectedScenario, expectedErrorPattern });
  const summaryLine = combined
    .split(/\r?\n/)
    .filter((l) => /Error:|AssertionError|✗|PASS |必须经受控入口/.test(l))
    .slice(0, 2)
    .join(' | ');
  return { status: res.status, timedOut, verdict, summaryLine, output: combined };
}

function linkDir(target, linkPath) {
  if (!fs.existsSync(target) || fs.existsSync(linkPath)) return;
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

function syncWorkingTreeChanges(srcRoot, wtDir) {
  // 1. 同步所有相对 HEAD 的改动（同时覆盖已暂存 staged、未暂存 unstaged、删除与重命名！）
  const diffRes = spawnSync('git', ['diff', '--name-status', '-z', 'HEAD'], { cwd: srcRoot, encoding: 'buffer' });
  if (diffRes.status !== 0) {
    throw new Error(`读取工作树差异失败: ${(diffRes.stderr || '').toString('utf8')}`);
  }
  const tokens = diffRes.stdout.toString('utf8').split('\0').filter(Boolean);
  for (let i = 0; i < tokens.length; i += 1) {
    const status = tokens[i];
    if (status.startsWith('R') || status.startsWith('C')) {
      const oldRel = tokens[i + 1];
      const newRel = tokens[i + 2];
      i += 2;
      if (status.startsWith('R') && oldRel) {
        fs.rmSync(path.join(wtDir, oldRel), { force: true });
      }
      if (newRel && fs.existsSync(path.join(srcRoot, newRel))) {
        const dst = path.join(wtDir, newRel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(path.join(srcRoot, newRel), dst);
      }
      continue;
    }
    const rel = tokens[i + 1];
    i += 1;
    if (!rel) continue;
    const src = path.join(srcRoot, rel);
    const dst = path.join(wtDir, rel);
    if (status === 'D' || !fs.existsSync(src)) {
      fs.rmSync(dst, { force: true });
    } else if (fs.statSync(src).isFile()) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
  }
  // 2. 同步新增未跟踪（未被 .gitignore 忽略）的文件
  const untrackedRes = spawnSync('git', ['ls-files', '--others', '--exclude-standard', '-z', '--', ...FINGERPRINT_PATHS], {
    cwd: srcRoot,
    encoding: 'buffer',
  });
  if (untrackedRes.status === 0) {
    const untracked = untrackedRes.stdout.toString('utf8').split('\0').filter(Boolean);
    for (const rel of untracked) {
      const src = path.join(srcRoot, rel);
      const dst = path.join(wtDir, rel);
      if (fs.existsSync(src) && fs.statSync(src).isFile()) {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
      }
    }
  }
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
  syncWorkingTreeChanges(ROOT, wtDir);
  // 强制核对源工作树与隔离工作树源码指纹完全一致（防止暂存/未跟踪/删除漏同步导致测到旧代码！）
  const srcFp = computeSourceFingerprint(ROOT);
  const wtFp = computeSourceFingerprint(wtDir);
  if (srcFp !== wtFp) {
    removeIsolatedWorktree({ tmpBase, wtDir });
    throw new Error(`隔离工作树源码指纹与源工作树不一致（src=${srcFp.slice(0, 12)}, wt=${wtFp.slice(0, 12)}），已中止变异自检`);
  }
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
  return { tmpBase, wtDir, fingerprint: srcFp };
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
      id: m.id, suite: m.suite, isControl: Boolean(m.isControl), expectedScenario: m.expectedScenario, targetFile: m.targetFile, description: m.description,
    })), null, 2));
    return;
  }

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
    const { wtDir, fingerprint } = wtCtx;

    // 1. 基线校验：确认每个目标测试文件在未变异状态下均通过（exit=0）
    const uniqueTestFiles = [...new Set(allToCheck.map((m) => m.testFile))];
    const baselineFailures = [];
    for (const tf of uniqueTestFiles) {
      const baseRes = runViaControlledRunner(wtDir, tf, opts.timeoutMs, null);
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
        outcome = runViaControlledRunner(wtDir, mutant.testFile, opts.timeoutMs, mutant.expectedScenario, mutant.expectedErrorPattern || null);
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
        expectedScenario: mutant.expectedScenario,
        expectedErrorPattern: mutant.expectedErrorPattern || null,
        targetFile: mutant.targetFile,
        description: mutant.description,
        verdict: outcome.verdict,
        killed: outcome.verdict === 'killed',
        exitCode: outcome.status,
        timedOut: outcome.timedOut,
        detail: outcome.summaryLine,
        rawOutput: outcome.output,
      });
    }

    // 规则独立性交叉检查：仅在运行完整变异集时，将每份真实失败输出喂给所有变异规则，
    // 确保没有任何一条规则误命中其他变异的失败报告（零交叉误判）！
    const controlResults = results.filter((r) => r.isControl);
    const mutantResults = results.filter((r) => !r.isControl);
    const crossMatches = [];
    if (!opts.only) {
      for (const actual of mutantResults) {
        for (const rule of mutantResults) {
          if (actual.id === rule.id) continue;
          const v = classifyRunOutcome({
            status: actual.exitCode,
            timedOut: actual.timedOut,
            output: actual.rawOutput,
            expectedScenario: rule.expectedScenario,
            expectedErrorPattern: rule.expectedErrorPattern,
          });
          if (v === 'killed') {
            crossMatches.push({ actualMutant: actual.id, alsoMatchedRule: rule.id });
          }
        }
      }
    }
    const cleanResults = results.map(({ rawOutput, ...rest }) => rest);

    const controlFalsePositives = controlResults.filter((r) => r.verdict !== 'survived');
    const killedCount = mutantResults.filter((r) => r.verdict === 'killed').length;
    const survivedCount = mutantResults.filter((r) => r.verdict === 'survived').length;
    const entryRejectedCount = results.filter((r) => r.verdict === 'entry_rejected').length;
    const infraErrorCount = results.filter((r) => r.verdict === 'infra_error' || r.verdict === 'timeout' || r.verdict === 'unexpected_failure').length;
    const report = {
      ok: controlFalsePositives.length === 0
        && killedCount === mutantResults.length
        && entryRejectedCount === 0
        && infraErrorCount === 0
        && crossMatches.length === 0,
      runner: 'server/test/run-one.js',
      isolatedWorktree: true,
      sourceFingerprint: fingerprint,
      total: mutantResults.length,
      killed: killedCount,
      survived: survivedCount,
      entryRejected: entryRejectedCount,
      infraErrors: infraErrorCount,
      crossMatches,
      controlChecked: controlResults.length,
      controlFalsePositives: controlFalsePositives.length,
      killRatePct: mutantResults.length ? Math.round((killedCount / mutantResults.length) * 10000) / 100 : 0,
      results: cleanResults,
    };

    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`\n【变异测试自检报告（隔离工作树 + 指纹校验 ${fingerprint.slice(0, 12)} + run-one.js）】真实检出 ${killedCount}/${mutantResults.length} (${report.killRatePct}%) · 对照误报 ${controlFalsePositives.length} · 交叉误判 ${crossMatches.length} · 入口拒绝 ${entryRejectedCount} · 异常/非预期 ${infraErrorCount}`);
      for (const r of cleanResults) {
        const icon = r.isControl
          ? (r.verdict === 'survived' ? '✅ CONTROL_OK' : '🔴 CONTROL_FALSE_POS')
          : (r.verdict === 'killed' ? '✅ KILLED' : `🔴 ${r.verdict.toUpperCase()}`);
        console.log(`  ${icon} [${r.suite}] ${r.id} (exit=${r.exitCode}): ${r.description}`);
      }
      for (const cm of crossMatches) {
        console.log(`  🔴 CROSS_MATCH: ${cm.actualMutant} 失败报告额外命中规则 ${cm.alsoMatchedRule}`);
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

module.exports = { MUTANTS, CONTROL_MUTANT, buildMutatedContent, classifyRunOutcome, computeSourceFingerprint };

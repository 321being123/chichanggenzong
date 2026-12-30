'use strict';

/**
 * 业务覆盖率与已知待修复缺陷棘轮跟踪器（全站测试体系升级 A + C）
 *
 * 严格匹配原则（防吞新 Bug）：
 *  - 只有同时满足 suite、scenario、expectedErrorType 与 expectedErrorPattern 全部匹配，
 *    才将失败归类为 known_open_defect；
 *  - 任何无关异常（如 TypeError / ReferenceError / 返回结构变更）一律硬失败（exit 1）。
 */

const fs = require('fs');
const path = require('path');

const COVERAGE_PREFIX = '[COVERAGE] ';
const DEFAULT_DEFECTS_PATH = path.resolve(__dirname, '..', 'fixtures', 'known-open-defects.json');
const REQUIRED_BUSINESS_SUITES = Object.freeze(['T01', 'T02', 'T03', 'T04', 'T05', 'T06', 'T07', 'T08']);

function loadKnownOpenDefects(filePath = DEFAULT_DEFECTS_PATH) {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const list = Array.isArray(raw && raw.defects) ? raw.defects : [];
    const byId = new Map();
    for (const item of list) {
      if (item && item.id) byId.set(String(item.id), item);
    }
    return byId;
  } catch (_) {
    return new Map();
  }
}

function matchesExpectedDefect(def, { suiteId, scenarioName, error }) {
  if (!def || typeof def !== 'object') return { matched: false, reason: 'defect_not_registered' };
  // 强制四个匹配字段全部存在且非空，缺任一字段一律拒绝，严禁退化为通配吞掉无关异常
  const requiredFields = ['suite', 'scenario', 'expectedErrorType', 'expectedErrorPattern'];
  for (const field of requiredFields) {
    if (typeof def[field] !== 'string' || !def[field].trim()) {
      return { matched: false, reason: `missing_${field}` };
    }
  }
  if (def.suite !== String(suiteId)) {
    return { matched: false, reason: `suite_mismatch(expected=${def.suite}, actual=${suiteId})` };
  }
  if (def.scenario !== String(scenarioName)) {
    return { matched: false, reason: `scenario_mismatch(expected=${def.scenario}, actual=${scenarioName})` };
  }
  const actualType = error && error.name ? String(error.name) : 'Error';
  if (actualType !== def.expectedErrorType) {
    return { matched: false, reason: `error_type_mismatch(expected=${def.expectedErrorType}, actual=${actualType})` };
  }
  const message = error && error.message ? String(error.message) : String(error || '');
  let re;
  try {
    re = new RegExp(def.expectedErrorPattern);
  } catch (_) {
    return { matched: false, reason: 'invalid_expected_error_pattern' };
  }
  if (!re.test(message)) {
    return { matched: false, reason: `error_message_mismatch(pattern=${def.expectedErrorPattern})` };
  }
  return { matched: true, reason: null };
}

function createSuiteTracker(suiteId, domainLabel, options = {}) {
  const knownDefects = loadKnownOpenDefects(options.defectsPath);
  const strictKnownDefects = String(process.env.STRICT_KNOWN_DEFECTS || '') === '1'
    || Boolean(options.strictKnownDefects);
  const scenarios = [];
  const hardFailures = [];

  async function runScenario(name, fn, meta = {}) {
    const defectId = meta.defectId ? String(meta.defectId) : null;
    const started = Date.now();
    try {
      await fn();
      const durationMs = Date.now() - started;
      if (defectId && knownDefects.has(defectId)) {
        const entry = {
          name,
          status: 'fixed_ready_to_close',
          defectId,
          issueRef: knownDefects.get(defectId).issueRef || null,
          durationMs,
        };
        scenarios.push(entry);
        console.log(`  [FIXED_READY_TO_CLOSE] ${suiteId}/${name} (${defectId}) 已转绿，请从 known-open-defects.json 移除以锁定回归`);
        return entry;
      }
      const entry = { name, status: 'pass', defectId: null, durationMs };
      scenarios.push(entry);
      return entry;
    } catch (error) {
      const durationMs = Date.now() - started;
      const message = error && error.message ? error.message : String(error);
      const def = defectId ? knownDefects.get(defectId) : null;
      if (def && !strictKnownDefects) {
        const check = matchesExpectedDefect(def, { suiteId, scenarioName: name, error });
        if (check.matched) {
          const entry = {
            name,
            status: 'known_open_defect',
            defectId,
            issueRef: def.issueRef || null,
            ownerBranch: def.ownerBranch || null,
            error: message.slice(0, 500),
            durationMs,
          };
          scenarios.push(entry);
          console.log(`  [KNOWN_OPEN_DEFECT] ${suiteId}/${name} (${defectId} / ${def.issueRef || 'open'}) 精确匹配已知缺陷: ${message.split('\n')[0]}`);
          return entry;
        }
        console.error(`  ✗ ${suiteId}/${name} 抛出了与已知缺陷 ${defectId} 不匹配的异常 (${check.reason})，按新 Bug 硬失败处理！`);
      }
      const entry = {
        name,
        status: 'fail',
        defectId,
        errorType: error && error.name ? String(error.name) : 'Error',
        error: message.slice(0, 500),
        durationMs,
      };
      scenarios.push(entry);
      hardFailures.push(entry);
      console.error(`  ✗ ${suiteId}/${name}: ${message.split('\n')[0]}`);
      return entry;
    }
  }

  function finish() {
    const passed = scenarios.filter((s) => s.status === 'pass' || s.status === 'fixed_ready_to_close').length;
    const knownOpen = scenarios.filter((s) => s.status === 'known_open_defect');
    const fixedReady = scenarios.filter((s) => s.status === 'fixed_ready_to_close');
    const failed = scenarios.filter((s) => s.status === 'fail');
    const summary = {
      suiteId,
      domainLabel,
      total: scenarios.length,
      passed,
      failed: failed.length,
      knownOpenDefects: knownOpen.map((s) => ({
        id: s.defectId,
        scenario: s.name,
        issueRef: s.issueRef,
        ownerBranch: s.ownerBranch,
        error: s.error,
      })),
      fixedReadyToClose: fixedReady.map((s) => ({
        id: s.defectId,
        scenario: s.name,
        issueRef: s.issueRef,
      })),
      failedScenarios: failed.map((s) => ({ name: s.name, errorType: s.errorType, error: s.error })),
      scenarios: scenarios.map((s) => ({ name: s.name, status: s.status, defectId: s.defectId, durationMs: s.durationMs })),
    };
    console.log(COVERAGE_PREFIX + JSON.stringify(summary));
    if (failed.length > 0) {
      const err = new Error(`${suiteId}（${domainLabel}）存在 ${failed.length} 个未预期失败场景：${failed.map((f) => f.name).join('、')}`);
      err.suiteSummary = summary;
      throw err;
    }
    console.log(`PASS ${suiteId} (${domainLabel}): total=${summary.total} passed=${passed} knownOpen=${knownOpen.length} fixedReady=${fixedReady.length}`);
    return summary;
  }

  return { runScenario, finish, scenarios };
}

function parseCoverageLines(output) {
  const results = [];
  const lines = String(output || '').split(/\r?\n/);
  for (const line of lines) {
    const idx = line.indexOf(COVERAGE_PREFIX);
    if (idx === -1) continue;
    try {
      const payload = JSON.parse(line.slice(idx + COVERAGE_PREFIX.length));
      if (payload && payload.suiteId) results.push(payload);
    } catch (_) {
      // 忽略无法解析的日志行
    }
  }
  return results;
}

function buildBusinessCoverageReport({
  suiteSummaries = [],
  runStats = {},
  perfReport = null,
  postDeployReport = null,
  unverifiedItems = [],
}) {
  const byId = new Map();
  const duplicateSuites = [];
  for (const s of suiteSummaries) {
    if (byId.has(s.suiteId)) duplicateSuites.push(s.suiteId);
    byId.set(s.suiteId, s);
  }
  const missingSuites = REQUIRED_BUSINESS_SUITES.filter((id) => !byId.has(id));
  const emptySuites = REQUIRED_BUSINESS_SUITES.filter((id) => byId.has(id) && Number(byId.get(id).total || 0) <= 0);
  const consistencyErrors = [];
  const registeredDefects = loadKnownOpenDefects();

  const knownOpenAll = [];
  const fixedReadyAll = [];
  let totalScenarios = 0;
  let passedScenarios = 0;
  let failedScenarios = 0;

  for (const s of suiteSummaries) {
    const sid = s && s.suiteId ? String(s.suiteId) : '(空)';
    const declaredTotal = s && s.total;
    const declaredPassed = s && s.passed;
    const declaredFailed = s && s.failed;
    const declaredKnownList = Array.isArray(s && s.knownOpenDefects) ? s.knownOpenDefects : null;
    const declaredKnownOpen = declaredKnownList ? declaredKnownList.length : 0;
    const scenarioList = Array.isArray(s && s.scenarios) ? s.scenarios : null;

    if (!Number.isInteger(declaredTotal) || declaredTotal < 0) {
      consistencyErrors.push(`${sid}: total 非法 (${JSON.stringify(declaredTotal)})`);
    }
    if (!Number.isInteger(declaredPassed) || declaredPassed < 0) {
      consistencyErrors.push(`${sid}: passed 非法 (${JSON.stringify(declaredPassed)})`);
    }
    if (!Number.isInteger(declaredFailed) || declaredFailed < 0) {
      consistencyErrors.push(`${sid}: failed 非法 (${JSON.stringify(declaredFailed)})`);
    }
    if (!declaredKnownList) {
      consistencyErrors.push(`${sid}: 缺少 knownOpenDefects 数组`);
    } else {
      for (const d of declaredKnownList) {
        const dId = d && d.id ? String(d.id).trim() : '';
        if (!dId || !registeredDefects.has(dId)) {
          consistencyErrors.push(`${sid}: 未登记的已知缺陷 ID (${dId || '空'})`);
        }
      }
    }
    if (!scenarioList || scenarioList.length === 0) {
      consistencyErrors.push(`${sid}: 缺少 scenarios 执行明细`);
    } else {
      const seenScenarioNames = new Set();
      let detailPassed = 0;
      let detailFailed = 0;
      let detailKnownOpen = 0;
      for (const item of scenarioList) {
        const scName = item && typeof item.name === 'string' ? item.name.trim() : '';
        if (!scName) {
          consistencyErrors.push(`${sid}: scenarios 明细存在空场景名`);
        } else if (seenScenarioNames.has(scName)) {
          consistencyErrors.push(`${sid}: scenarios 明细存在重复场景名 ${scName}`);
        } else {
          seenScenarioNames.add(scName);
        }
        const status = item && item.status;
        if (status === 'pass' || status === 'fixed_ready_to_close') detailPassed += 1;
        else if (status === 'fail') detailFailed += 1;
        else if (status === 'known_open_defect') detailKnownOpen += 1;
        else consistencyErrors.push(`${sid}: scenarios 明细存在未知状态 ${JSON.stringify(status)}`);
      }
      const detailTotal = scenarioList.length;
      if (detailTotal !== declaredTotal) {
        consistencyErrors.push(`${sid}: 声明 total=${declaredTotal} 与明细条数 ${detailTotal} 不一致`);
      }
      if (detailPassed !== declaredPassed) {
        consistencyErrors.push(`${sid}: 声明 passed=${declaredPassed} 与明细通过数 ${detailPassed} 不一致`);
      }
      if (detailFailed !== declaredFailed) {
        consistencyErrors.push(`${sid}: 声明 failed=${declaredFailed} 与明细失败数 ${detailFailed} 不一致`);
      }
      if (detailKnownOpen !== declaredKnownOpen) {
        consistencyErrors.push(`${sid}: 声明 knownOpen=${declaredKnownOpen} 与明细已知缺陷数 ${detailKnownOpen} 不一致`);
      }
    }
    if (Number.isInteger(declaredTotal) && Number.isInteger(declaredPassed) && Number.isInteger(declaredFailed)
      && declaredPassed + declaredFailed + declaredKnownOpen !== declaredTotal) {
      consistencyErrors.push(`${sid}: 计数不自洽 (passed=${declaredPassed} + failed=${declaredFailed} + knownOpen=${declaredKnownOpen} != total=${declaredTotal})`);
    }

    totalScenarios += Number.isInteger(declaredTotal) ? declaredTotal : 0;
    passedScenarios += Number.isInteger(declaredPassed) ? declaredPassed : 0;
    failedScenarios += Number.isInteger(declaredFailed) ? declaredFailed : 0;
    for (const d of declaredKnownList || []) knownOpenAll.push({ suiteId: s.suiteId, ...d });
    for (const f of (s && s.fixedReadyToClose) || []) fixedReadyAll.push({ suiteId: s.suiteId, ...f });
  }

  const dimStatus = (ids) => {
    const missing = ids.filter((id) => !byId.has(id));
    if (missing.length === ids.length) return '未执行';
    const selected = ids.map((id) => byId.get(id)).filter(Boolean);
    const f = selected.reduce((n, s) => n + Number(s.failed || 0), 0);
    const k = selected.reduce((n, s) => n + (s.knownOpenDefects ? s.knownOpenDefects.length : 0), 0);
    const p = selected.reduce((n, s) => n + Number(s.passed || 0), 0);
    const t = selected.reduce((n, s) => n + Number(s.total || 0), 0);
    const suffix = missing.length ? `（缺 ${missing.join('/')}）` : '';
    if (f > 0) return `失败（通过 ${p}/${t}，失败 ${f}）${suffix}`;
    if (k > 0) return `含已知待修缺陷（通过 ${p}/${t}，待修 ${k}）${suffix}`;
    if (missing.length) return `部分已验（通过 ${p}/${t}）${suffix}`;
    return `通过（${p}/${t}）`;
  };

  const unverifiedList = [...unverifiedItems];
  if (missingSuites.length) unverifiedList.push(`缺少专项：${missingSuites.join('、')}`);
  if (emptySuites.length) unverifiedList.push(`零场景专项：${emptySuites.join('、')}`);
  if (duplicateSuites.length) unverifiedList.push(`重复专项：${[...new Set(duplicateSuites)].join('、')}`);
  if (consistencyErrors.length) unverifiedList.push(`明细不一致 ${consistencyErrors.length} 项`);
  if (knownOpenAll.length) {
    unverifiedList.push(`已知待修缺陷 ${knownOpenAll.length} 项：${knownOpenAll.map((d) => `${d.id}(${d.issueRef || d.suiteId})`).join('、')}`);
  }

  const dimensions = [
    {
      dimension: '自动测试',
      result: Number(runStats.fail || 0) === 0
        ? `通过 ${runStats.pass || 0} · 失败 0 · 跳过 ${runStats.skip || 0}`
        : `通过 ${runStats.pass || 0} · 失败 ${runStats.fail || 0} · 跳过 ${runStats.skip || 0}`,
    },
    { dimension: '核心业务流程', result: dimStatus(['T04']) },
    { dimension: '后台计划任务', result: dimStatus(['T01', 'T02', 'T06']) },
    { dimension: '金融数据一致性', result: dimStatus(['T05']) },
    { dimension: '缓存一致性', result: dimStatus(['T03']) },
    {
      dimension: '性能退化',
      result: perfReport
        ? (perfReport.ok ? '无超限项' : `发现退化/超限（失败 ${perfReport.failed || 0}）`)
        : '独立专项（按需运行 npm run test:perf）',
    },
    { dimension: '历史线上反馈回归', result: dimStatus(['T07', 'T08']) },
    { dimension: '未验项目', result: unverifiedList.length ? unverifiedList.join('；') : '无' },
  ];

  return {
    generatedAt: new Date().toISOString(),
    runId: runStats.runId || null,
    codeTreeHash: runStats.codeTreeHash || null,
    complete: missingSuites.length === 0
      && emptySuites.length === 0
      && duplicateSuites.length === 0
      && consistencyErrors.length === 0
      && failedScenarios === 0,
    missingSuites,
    emptySuites,
    duplicateSuites: [...new Set(duplicateSuites)],
    consistencyErrors,
    totals: {
      suites: suiteSummaries.length,
      requiredSuites: REQUIRED_BUSINESS_SUITES.length,
      scenarios: totalScenarios,
      passed: passedScenarios,
      failed: failedScenarios,
      knownOpenDefects: knownOpenAll.length,
      fixedReadyToClose: fixedReadyAll.length,
    },
    knownOpenDefects: knownOpenAll,
    fixedReadyToClose: fixedReadyAll,
    suites: suiteSummaries,
    postDeploy: postDeployReport || null,
    dimensions,
  };
}

function formatCoverageTable(report) {
  const lines = ['\n【业务覆盖报告】'];
  for (const row of report.dimensions || []) {
    lines.push(`  - ${row.dimension}：${row.result}`);
  }
  if (report.totals) {
    lines.push(`  - 八大专项合计：${report.totals.suites}/${report.totals.requiredSuites || REQUIRED_BUSINESS_SUITES.length} 组 / ${report.totals.scenarios} 场景（通过 ${report.totals.passed} · 已知待修 ${report.totals.knownOpenDefects} · 失败 ${report.totals.failed}）`);
  }
  if (report.missingSuites && report.missingSuites.length > 0) {
    lines.push(`  - [覆盖不完整] 缺少专项：${report.missingSuites.join('、')}`);
  }
  if (report.fixedReadyToClose && report.fixedReadyToClose.length > 0) {
    lines.push(`  - [待收紧基线] 已转绿可移除缺陷：${report.fixedReadyToClose.map((f) => f.id).join('、')}`);
  }
  return lines.join('\n');
}

module.exports = {
  COVERAGE_PREFIX,
  REQUIRED_BUSINESS_SUITES,
  loadKnownOpenDefects,
  matchesExpectedDefect,
  createSuiteTracker,
  parseCoverageLines,
  buildBusinessCoverageReport,
  formatCoverageTable,
};

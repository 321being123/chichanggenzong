#!/usr/bin/env node
'use strict';

/**
 * 统一业务专项回归入口（T01–T08）
 *
 * 解决各 Agent 拼接长文件名或误传多个文件给 run-one.js 导致漏跑的问题：
 *   npm.cmd run test:business                       # 运行全部 T01–T08
 *   npm.cmd run test:business -- --suites=T01,T02   # 仅运行指定专项
 *   npm.cmd run test:business:strict                # STRICT_KNOWN_DEFECTS=1 硬失败验收
 */

const { spawnSync } = require('child_process');
const path = require('path');
const {
  parseCoverageLines,
  buildBusinessCoverageReport,
  formatCoverageTable,
  REQUIRED_BUSINESS_SUITES,
} = require('./lib/businessCoverage');

const SUITE_FILES = Object.freeze({
  T01: 'server/test/suite-t01-scheduler-conflicts.test.js',
  T02: 'server/test/suite-t02-data-quality-alert-recovery.test.js',
  T03: 'server/test/suite-t03-cache-consistency-capacity.test.js',
  T04: 'server/test/suite-t04-core-business-e2e.test.js',
  T05: 'server/test/suite-t05-financial-units-precision.test.js',
  T06: 'server/test/suite-t06-history-incremental-mixed.test.js',
  T07: 'server/test/suite-t07-frontend-concurrency-recovery.test.js',
  T08: 'server/test/suite-t08-telemetry-and-env-parity.test.js',
});

function parseArgs(argv) {
  let suites = [...REQUIRED_BUSINESS_SUITES];
  let suitesSeen = false;
  let strict = false;
  for (const arg of argv) {
    if (arg === '--strict') strict = true;
    else if (arg.startsWith('--suites=')) {
      if (suitesSeen) throw new Error('不能重复指定 --suites 参数，请合并为 --suites=T01,T02');
      suitesSeen = true;
      const requested = arg.slice('--suites='.length).split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
      if (!requested.length) throw new Error('--suites 不能为空');
      for (const id of requested) {
        if (!SUITE_FILES[id]) throw new Error(`未知业务专项编号: ${id}（可选: ${REQUIRED_BUSINESS_SUITES.join(', ')}）`);
      }
      suites = [...new Set(requested)];
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return { suites, strict };
}

function main() {
  const { suites, strict } = parseArgs(process.argv.slice(2));
  const rootDir = path.resolve(__dirname, '..', '..');
  const env = strict ? { ...process.env, STRICT_KNOWN_DEFECTS: '1' } : { ...process.env };
  const coverages = [];
  let pass = 0;
  let fail = 0;
  const failedIds = [];

  for (const id of suites) {
    const rel = SUITE_FILES[id];
    console.log(`\n=== [${id}] ${rel} ===`);
    const res = spawnSync(process.execPath, ['server/test/run-one.js', rel], {
      cwd: rootDir,
      env,
      encoding: 'utf8',
    });
    const combined = `${res.stdout || ''}${res.stderr || ''}`;
    process.stdout.write(res.stdout || '');
    process.stderr.write(res.stderr || '');
    coverages.push(...parseCoverageLines(combined));
    if (res.status === 0) pass += 1;
    else { fail += 1; failedIds.push(id); }
  }

  const report = buildBusinessCoverageReport({
    suiteSummaries: coverages,
    runStats: { pass, fail, skip: 0 },
  });
  console.log(formatCoverageTable(report));
  if (fail > 0) {
    console.error(`\n业务专项执行失败（${failedIds.join(', ')}）`);
    process.exit(1);
  }
  // 校验本次实际要求执行的每一个专项均产出了唯一的、非零场景的覆盖报告
  const counts = new Map();
  for (const cov of coverages) {
    counts.set(cov.suiteId, (counts.get(cov.suiteId) || 0) + 1);
  }
  const missingReq = suites.filter((id) => !counts.has(id));
  const dupReq = suites.filter((id) => (counts.get(id) || 0) > 1);
  const emptyReq = coverages.filter((c) => suites.includes(c.suiteId) && Number(c.total || 0) <= 0).map((c) => c.suiteId);
  if (missingReq.length || dupReq.length || emptyReq.length) {
    console.error(`\n业务覆盖证据不完整（missing=${missingReq.join(',') || '无'} duplicate=${dupReq.join(',') || '无'} empty=${emptyReq.join(',') || '无'}）`);
    process.exit(1);
  }
  if (suites.length === REQUIRED_BUSINESS_SUITES.length && !report.complete) {
    console.error(`\n业务覆盖报告不完整，缺少专项：${report.missingSuites.join(', ')}`);
    process.exit(1);
  }
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error('[test:business] 参数或执行错误:', err.message);
    process.exit(2);
  }
}

module.exports = { SUITE_FILES, parseArgs };

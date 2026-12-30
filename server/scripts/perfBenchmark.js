#!/usr/bin/env node
'use strict';

/**
 * 独立性能基准与版本对比门禁（全站测试体系升级 B）
 *
 * 目标：
 *  1. 分离于常规 test:all，按需在架构/缓存/数据库/核心链路变更时独立运行；
 *  2. 统一采集核心场景的 P50/P95/min/max（热查询、冷查询、4 路并发），
 *     默认校验目标：
 *       - stock_selection_cache_hit <= 500 ms
 *       - stock_selection_cold_query <= 5000 ms
 *       - bond_list_cached <= 1000 ms
 *       - stock_info_local <= 1000 ms
 *       - holdings_first_screen <= 1000 ms
 *       - nav_save_fast_path <= 1000 ms
 *       - indices_history_cached <= 1000 ms
 *       - stock_selection_4way_concurrent: 无超时、无 503
 *  3. 自动与上一稳定版本基线 JSON 对比：
 *       - 退化 < 10%  -> ok (record)
 *       - 退化 10%-20% -> warn
 *       - 退化 > 20%  -> fail (阻断发布)
 *       - 结果错误/超时/503 -> hard_fail (直接判失败)
 *
 * 用法：
 *   node server/scripts/perfBenchmark.js --dry-run --iterations=5 --out=data/test-evidence/perf-current.json
 *   node server/scripts/perfBenchmark.js --dry-run --compare=data/test-evidence/perf-baseline.json
 *   node server/scripts/perfBenchmark.js --compare-only=data/test-evidence/perf-current.json --baseline=data/test-evidence/perf-baseline.json
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPublicReadCache } = require('../db/publicReadCache');
const NavMath = require('../../public/shared/nav-math');

const PERF_TARGETS_MS = Object.freeze({
  stock_selection_cache_hit: 500,
  stock_selection_cold_query: 5000,
  cache_write_5k_payload: 500,
  bond_list_cached: 1000,
  stock_info_local: 1000,
  holdings_first_screen: 1000,
  nav_save_fast_path: 1000,
  indices_history_cached: 1000,
  stock_selection_4way_concurrent: 5000,
});

function percentile(values, pct) {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const idx = Math.min(Math.max(Math.ceil((pct / 100) * sorted.length) - 1, 0), sorted.length - 1);
  return sorted[idx];
}

function summarizeSamples(samples, errors = 0, timeouts = 0, status503 = 0) {
  const finite = samples.filter((v) => Number.isFinite(v));
  return {
    count: finite.length,
    minMs: finite.length ? Math.round(Math.min(...finite) * 100) / 100 : null,
    p50Ms: finite.length ? Math.round(percentile(finite, 50) * 100) / 100 : null,
    p95Ms: finite.length ? Math.round(percentile(finite, 95) * 100) / 100 : null,
    maxMs: finite.length ? Math.round(Math.max(...finite) * 100) / 100 : null,
    errors,
    timeouts,
    status503,
  };
}

/**
 * 将当前基准结果与上一稳定版本基线对比。
 * 使用 P95（缺失时退回 P50），避免单次抖动造成误判。
 */
function validatePerfReport(report, label) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    throw new Error(`无效${label}文件：根节点必须是 JSON 对象`);
  }
  if (!report.scenarios || typeof report.scenarios !== 'object' || Array.isArray(report.scenarios)) {
    throw new Error(`无效${label}文件：缺少 scenarios 对象（禁止把普通 JSON 如 package.json 当作性能报告）`);
  }
  const entries = Object.entries(report.scenarios);
  if (!entries.length) {
    throw new Error(`无效${label}文件：scenarios 为空，无法进行版本性能对比`);
  }
  for (const [name, s] of entries) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) {
      throw new Error(`无效${label}场景 ${name}：必须是对象`);
    }
    const hasP50 = s.p50Ms !== undefined;
    const hasP95 = s.p95Ms !== undefined;
    if (!hasP50 && !hasP95) {
      throw new Error(`无效${label}场景 ${name}：至少需要 p50Ms 或 p95Ms`);
    }
    if (hasP50 && (typeof s.p50Ms !== 'number' || !Number.isFinite(s.p50Ms) || s.p50Ms < 0)) {
      throw new Error(`无效${label}场景 ${name}：p50Ms 必须是非负有限数字（实得 ${JSON.stringify(s.p50Ms)}）`);
    }
    if (hasP95 && (typeof s.p95Ms !== 'number' || !Number.isFinite(s.p95Ms) || s.p95Ms < 0)) {
      throw new Error(`无效${label}场景 ${name}：p95Ms 必须是非负有限数字（实得 ${JSON.stringify(s.p95Ms)}）`);
    }
    if (s.count !== undefined && (typeof s.count !== 'number' || !Number.isFinite(s.count) || s.count <= 0)) {
      throw new Error(`无效${label}场景 ${name}：样本数 count 必须为正整数（实得 ${JSON.stringify(s.count)}）`);
    }
  }
}

function validateBaselineReport(baseline) {
  validatePerfReport(baseline, '基线');
}

function evaluateReportHealth(report) {
  validatePerfReport(report, '当前报告');
  const checks = [];
  let hardErrorCount = 0;
  let targetFailureCount = 0;
  for (const [name, cur] of Object.entries(report.scenarios)) {
    const hardError = Number(cur.errors || 0) > 0 || Number(cur.timeouts || 0) > 0 || Number(cur.status503 || 0) > 0;
    if (hardError) {
      hardErrorCount += 1;
      checks.push({
        scenario: name,
        verdict: 'hard_fail',
        reason: `出现错误/超时/503 (errors=${cur.errors || 0}, timeouts=${cur.timeouts || 0}, status503=${cur.status503 || 0})`,
      });
      continue;
    }
    const curVal = cur.p95Ms != null ? cur.p95Ms : cur.p50Ms;
    const target = PERF_TARGETS_MS[name] || null;
    if (target != null && curVal != null && curVal > target) {
      targetFailureCount += 1;
      checks.push({
        scenario: name,
        verdict: 'fail_target',
        reason: `超过目标值 ${target}ms (实得 ${curVal}ms)`,
      });
    } else {
      checks.push({ scenario: name, verdict: 'ok', reason: '无错误且未超目标耗时' });
    }
  }
  const failures = hardErrorCount + targetFailureCount;
  return {
    ok: failures === 0,
    hardErrorCount,
    targetFailureCount,
    failures,
    checks,
  };
}

function validateConcurrentResults(keys, results, expectedTotal) {
  if (!Array.isArray(results) || results.length !== keys.length) return false;
  for (let idx = 0; idx < keys.length; idx += 1) {
    const r = results[idx];
    if (!r || !r.value || typeof r.value !== 'object') return false;
    if (r.value.key !== keys[idx]) return false;
    if (typeof r.value.total !== 'number' || !Number.isFinite(r.value.total) || r.value.total !== expectedTotal) return false;
  }
  return true;
}

function compareBenchmarkReports(current, baseline, thresholds = {}) {
  validatePerfReport(current, '当前报告');
  validatePerfReport(baseline, '基线');
  const warnPct = thresholds.warnPct != null ? thresholds.warnPct : 10;
  const failPct = thresholds.failPct != null ? thresholds.failPct : 20;
  const minAbsDeltaMs = thresholds.minAbsDeltaMs != null ? thresholds.minAbsDeltaMs : 1.0;
  // 默认使用稳健中位数（p50）判定版本退化，避免少数 GC/系统负载毛刺造成 70% 误报；
  // 绝对耗时上限（PERF_TARGETS_MS）仍同时核对 p95。显式传入 metric='p95' 可切换。
  const metric = thresholds.metric === 'p95' ? 'p95' : 'p50';
  const pickMetric = (s, preferred) => {
    if (!s) return null;
    if (preferred === 'p50') return s.p50Ms != null ? s.p50Ms : s.p95Ms;
    return s.p95Ms != null ? s.p95Ms : s.p50Ms;
  };
  const currentScenarios = current.scenarios;
  const baselineScenarios = baseline.scenarios;
  const checks = [];
  let warnings = 0;
  let failures = 0;
  let hardErrorCount = 0;
  let regressionCount = 0;
  let targetFailureCount = 0;
  let comparedCount = 0;

  const envWarnings = [];
  if (current.node && baseline.node && current.node !== baseline.node) {
    envWarnings.push(`Node 版本不同 (${baseline.node} -> ${current.node})`);
  }
  if (current.env && baseline.env && current.env.platform && baseline.env.platform && current.env.platform !== baseline.env.platform) {
    envWarnings.push(`运行平台不同 (${baseline.env.platform} -> ${current.env.platform})`);
  }

  // 基线中登记但当前报告缺失的场景必须判失败，防止静默跳过退化检查
  for (const baseName of Object.keys(baselineScenarios)) {
    if (!Object.prototype.hasOwnProperty.call(currentScenarios, baseName)) {
      failures += 1;
      checks.push({
        scenario: baseName,
        verdict: 'fail_missing_scenario',
        reason: `基线场景 ${baseName} 在当前报告中缺失`,
        currentP95Ms: null,
        baselineP95Ms: pickMetric(baselineScenarios[baseName], 'p95'),
        deltaMs: null,
        deltaPct: null,
      });
    }
  }

  for (const [name, cur] of Object.entries(currentScenarios)) {
    const hardError = Number(cur.errors || 0) > 0 || Number(cur.timeouts || 0) > 0 || Number(cur.status503 || 0) > 0;
    if (hardError) {
      failures += 1;
      hardErrorCount += 1;
      checks.push({
        scenario: name,
        verdict: 'hard_fail',
        reason: `出现错误/超时/503 (errors=${cur.errors || 0}, timeouts=${cur.timeouts || 0}, status503=${cur.status503 || 0})`,
        currentP95Ms: cur.p95Ms,
        baselineP95Ms: baselineScenarios[name] ? baselineScenarios[name].p95Ms : null,
        deltaMs: null,
        deltaPct: null,
      });
      continue;
    }

    const base = baselineScenarios[name];
    const curCmpVal = pickMetric(cur, metric);
    const baseCmpVal = pickMetric(base, metric);
    const curTargetVal = pickMetric(cur, 'p95');
    const target = PERF_TARGETS_MS[name] || null;
    const overTarget = target != null && curTargetVal != null && curTargetVal > target;

    if (!base || baseCmpVal == null || baseCmpVal <= 0 || curCmpVal == null) {
      if (overTarget) {
        failures += 1;
        targetFailureCount += 1;
        checks.push({
          scenario: name,
          verdict: 'fail_target',
          reason: `超过目标值 ${target}ms (p95=${curTargetVal}ms)`,
          metric,
          currentMs: curCmpVal,
          baselineMs: baseCmpVal,
          currentP95Ms: curTargetVal,
          baselineP95Ms: pickMetric(base, 'p95'),
          targetMs: target,
          deltaMs: null,
          deltaPct: null,
        });
      } else {
        checks.push({
          scenario: name,
          verdict: 'record',
          reason: '无基线样本，仅记录当前基准',
          metric,
          currentMs: curCmpVal,
          baselineMs: null,
          currentP95Ms: curTargetVal,
          baselineP95Ms: null,
          targetMs: target,
          deltaMs: null,
          deltaPct: null,
        });
      }
      continue;
    }

    comparedCount += 1;
    const deltaMs = Math.round((curCmpVal - baseCmpVal) * 100) / 100;
    const deltaPct = Math.round(((curCmpVal - baseCmpVal) / baseCmpVal) * 10000) / 100;
    if (overTarget) {
      failures += 1;
      targetFailureCount += 1;
      checks.push({
        scenario: name,
        verdict: 'fail_target',
        reason: `超过目标值 ${target}ms (p95=${curTargetVal}ms，${metric} 较基线 ${deltaPct >= 0 ? '+' : ''}${deltaPct}% / ${deltaMs >= 0 ? '+' : ''}${deltaMs}ms)`,
        metric,
        currentMs: curCmpVal,
        baselineMs: baseCmpVal,
        currentP95Ms: curTargetVal,
        baselineP95Ms: pickMetric(base, 'p95'),
        targetMs: target,
        deltaMs,
        deltaPct,
      });
    } else if (deltaPct > failPct && deltaMs > minAbsDeltaMs) {
      failures += 1;
      regressionCount += 1;
      checks.push({
        scenario: name,
        verdict: 'fail_regression',
        reason: `(${metric}) 较基线退化 ${deltaPct}%（+${deltaMs}ms，超过 ${failPct}% 且 > ${minAbsDeltaMs}ms 阈值）`,
        metric,
        currentMs: curCmpVal,
        baselineMs: baseCmpVal,
        currentP95Ms: curTargetVal,
        baselineP95Ms: pickMetric(base, 'p95'),
        targetMs: target,
        deltaMs,
        deltaPct,
      });
    } else if (deltaPct >= warnPct && deltaMs >= minAbsDeltaMs) {
      warnings += 1;
      checks.push({
        scenario: name,
        verdict: 'warn',
        reason: `(${metric}) 较基线退化 ${deltaPct}%（+${deltaMs}ms，介于 ${warnPct}%～${failPct}%）`,
        metric,
        currentMs: curCmpVal,
        baselineMs: baseCmpVal,
        currentP95Ms: curTargetVal,
        baselineP95Ms: pickMetric(base, 'p95'),
        targetMs: target,
        deltaMs,
        deltaPct,
      });
    } else if (deltaPct >= warnPct && deltaMs < minAbsDeltaMs) {
      checks.push({
        scenario: name,
        verdict: 'ok',
        reason: `(${metric}) 变化 ${deltaPct >= 0 ? '+' : ''}${deltaPct}%（绝对差值 ${deltaMs}ms < 噪声阈值 ${minAbsDeltaMs}ms，视为环境抖动）`,
        metric,
        currentMs: curCmpVal,
        baselineMs: baseCmpVal,
        currentP95Ms: curTargetVal,
        baselineP95Ms: pickMetric(base, 'p95'),
        targetMs: target,
        deltaMs,
        deltaPct,
      });
    } else {
      checks.push({
        scenario: name,
        verdict: 'ok',
        reason: `(${metric}) 变化 ${deltaPct >= 0 ? '+' : ''}${deltaPct}%（在容许范围内）`,
        metric,
        currentMs: curCmpVal,
        baselineMs: baseCmpVal,
        currentP95Ms: curTargetVal,
        baselineP95Ms: pickMetric(base, 'p95'),
        targetMs: target,
        deltaMs,
        deltaPct,
      });
    }
  }

  if (comparedCount === 0) {
    failures += 1;
    checks.push({
      scenario: '*',
      verdict: 'invalid_baseline',
      reason: '当前结果与基线之间没有任何可比较的性能场景（禁止空比较返回 ok=true）',
      currentP95Ms: null,
      baselineP95Ms: null,
      deltaMs: null,
      deltaPct: null,
    });
  }

  return {
    ok: failures === 0 && comparedCount > 0,
    metric,
    comparedCount,
    warnings,
    failures,
    failed: failures,
    hardErrorCount,
    regressionCount,
    targetFailureCount,
    envWarnings,
    warnPct,
    failPct,
    minAbsDeltaMs,
    checks,
  };
}

async function timeFn(fn) {
  const start = process.hrtime.bigint();
  await fn();
  return Number(process.hrtime.bigint() - start) / 1e6;
}

/**
 * 确定性本地基准（--dry-run）：验证公共缓存、净值快路径与四路并发单飞本身无退化/无超限。
 * 生产规模 SQL 基准继续由 server/scripts/benchmarkSelectionQueries.js 在隔离库上执行。
 */
async function runDryRunBenchmarks(iterations = 15, options = {}) {
  const warmup = options.warmup != null ? Math.max(Number(options.warmup) || 0, 0) : 3;
  const cache = createPublicReadCache({ maxBytes: 64 * 1024 * 1024 });
  const sampleSelection = Array.from({ length: 5000 }, (_, i) => ({
    id: i, code: `${String(600000 + i)}.SH`, pb: 1.5, selected: i < 20,
  }));
  const sampleBonds = Array.from({ length: 320 }, (_, i) => ({
    code: `110${String(i).padStart(3, '0')}.SH`, price: 112.5, remain_size: 3.91,
  }));

  const scenarios = {};

  // 1. 公共缓存冷写入（5,000 条等体积结果；先预热消除 JIT/GC 首轮抖动）
  for (let w = 0; w < warmup; w += 1) {
    cache.clear();
    cache.set('selection_realtime', `CN:v2:warmup:${w}`, sampleSelection, { versionTag: `w${w}` });
  }
  const coldSamples = [];
  for (let i = 0; i < iterations; i += 1) {
    cache.clear();
    coldSamples.push(await timeFn(async () => {
      cache.set('selection_realtime', `CN:v2:${i}`, sampleSelection, { versionTag: `v${i}` });
    }));
  }
  scenarios.cache_write_5k_payload = summarizeSamples(coldSamples);

  // 2. 选股热缓存命中（预热 + 多轮采样）
  cache.set('selection_realtime', 'CN:v2:hot', sampleSelection, { versionTag: 'hot' });
  for (let w = 0; w < warmup * 2; w += 1) cache.get('selection_realtime', 'CN:v2:hot', 'hot');
  const hitSamples = [];
  for (let i = 0; i < iterations * 3; i += 1) {
    hitSamples.push(await timeFn(async () => {
      const hit = cache.get('selection_realtime', 'CN:v2:hot', 'hot');
      if (!hit) throw new Error('expected_cache_hit');
    }));
  }
  scenarios.stock_selection_cache_hit = summarizeSamples(hitSamples);

  // 3. 上市转债列表热缓存
  cache.set('bond_list', 'table', sampleBonds, { versionTag: 'v1' });
  for (let w = 0; w < warmup * 2; w += 1) cache.get('bond_list', 'table', 'v1');
  const bondSamples = [];
  for (let i = 0; i < iterations * 3; i += 1) {
    bondSamples.push(await timeFn(async () => {
      const hit = cache.get('bond_list', 'table', 'v1');
      if (!hit) throw new Error('expected_bond_hit');
    }));
  }
  scenarios.bond_list_cached = summarizeSamples(bondSamples);

  // 4. 净值快路径计算
  const navSamples = [];
  const navData = {
    cashBase: 100000,
    navHistory: [{ date: '2026-12-27', total_asset: 100000, nav: 1.0 }],
    cashFlows: [{ date: '2026-12-28', flow_type: 'external_transfer', amount: 5000, status: 'confirmed' }],
    trades: [{ date: '2026-12-28', direction: 'buy', amount: 10000, commission: 5 }],
  };
  for (let w = 0; w < warmup * 2; w += 1) {
    NavMath.cashAt(navData, '2026-12-28');
    NavMath.chainNav(1.0, 100000, 107000, 5000);
  }
  for (let i = 0; i < iterations * 3; i += 1) {
    navSamples.push(await timeFn(async () => {
      NavMath.cashAt(navData, '2026-12-28');
      NavMath.chainNav(1.0, 100000, 107000, 5000);
    }));
  }
  scenarios.nav_save_fast_path = summarizeSamples(navSamples);

  // 5. 四路并发股票筛选（不同市场与策略，校验零错误/零超时/零 503）
  for (let w = 0; w < warmup; w += 1) {
    await Promise.all(['CN:v2', 'CN:graham', 'HK:v2', 'HK:graham'].map((k) => cache.getOrBuild({
      namespace: 'selection_realtime',
      key: k,
      versionTag: `warmup:${w}`,
      build: async () => ({ key: k, total: sampleSelection.length }),
    })));
  }
  const concSamples = [];
  let concErrors = 0;
  for (let i = 0; i < iterations; i += 1) {
    concSamples.push(await timeFn(async () => {
      const keys = ['CN:v2', 'CN:graham', 'HK:v2', 'HK:graham'];
      const results = await Promise.all(keys.map((k) => cache.getOrBuild({
        namespace: 'selection_realtime',
        key: k,
        versionTag: `iter:${i}`,
        build: async () => ({ key: k, total: sampleSelection.length }),
      })));
      if (!validateConcurrentResults(keys, results, sampleSelection.length)) concErrors += 1;
    }));
  }
  scenarios.stock_selection_4way_concurrent = summarizeSamples(concSamples, concErrors, 0, 0);

  return {
    mode: 'dry-run-local',
    iterations,
    warmup,
    node: process.version,
    env: {
      platform: process.platform,
      arch: process.arch,
      cpuCount: os.cpus().length,
      loadAvg1m: Math.round((os.loadavg()[0] || 0) * 100) / 100,
    },
    measuredAt: new Date().toISOString(),
    targetsMs: PERF_TARGETS_MS,
    scenarios,
    note: '本地 dry-run 仅校验算法、公共缓存与并发控制无退化；生产规模 SQL 基准请配合 server/scripts/benchmarkSelectionQueries.js 在同规模隔离库执行。',
  };
}

function parseArgs(argv) {
  const opts = { dryRun: false, iterations: 15, out: null, compare: null, compareOnly: null, baseline: null };
  let compareSeen = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const takeNext = (flag) => {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) throw new Error(`${flag} 缺少文件路径参数`);
      i += 1;
      return next;
    };
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--iterations') opts.iterations = Math.max(Number(takeNext('--iterations')) || 1, 1);
    else if (arg.startsWith('--iterations=')) opts.iterations = Math.max(Number(arg.split('=')[1]) || 1, 1);
    else if (arg === '--out') opts.out = takeNext('--out');
    else if (arg.startsWith('--out=')) opts.out = arg.slice('--out='.length);
    else if (arg === '--compare' || arg.startsWith('--compare=')) {
      if (compareSeen) throw new Error('不能重复指定 --compare 参数（标准写法：npm.cmd run test:perf:compare -- baseline.json）');
      compareSeen = true;
      opts.compare = arg === '--compare' ? takeNext('--compare') : arg.slice('--compare='.length);
    }
    else if (arg === '--compare-only') opts.compareOnly = takeNext('--compare-only');
    else if (arg.startsWith('--compare-only=')) opts.compareOnly = arg.slice('--compare-only='.length);
    else if (arg === '--baseline') opts.baseline = takeNext('--baseline');
    else if (arg.startsWith('--baseline=')) opts.baseline = arg.slice('--baseline='.length);
    else throw new Error(`未知参数: ${arg}`);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let report;
  if (opts.compareOnly) {
    report = JSON.parse(fs.readFileSync(path.resolve(opts.compareOnly), 'utf8').replace(/^\uFEFF/, ''));
  } else {
    report = await runDryRunBenchmarks(opts.iterations);
  }

  let health = evaluateReportHealth(report);
  const baselinePath = opts.baseline || opts.compare;
  if (opts.compareOnly && !baselinePath) {
    throw new Error('--compare-only 必须同时指定 --baseline=<基线文件>');
  }
  let comparison = null;
  let retried = false;
  if (baselinePath) {
    const baseline = JSON.parse(fs.readFileSync(path.resolve(baselinePath), 'utf8').replace(/^\uFEFF/, ''));
    comparison = compareBenchmarkReports(report, baseline);
    // 仅在实时运行且仅出现性能退化（无 hardError / targetFailure）时自动复测一次，避免瞬时 GC/负载毛刺误报
    if (!opts.compareOnly && !comparison.ok && comparison.hardErrorCount === 0 && comparison.targetFailureCount === 0 && comparison.regressionCount > 0) {
      retried = true;
      report = await runDryRunBenchmarks(opts.iterations);
      health = evaluateReportHealth(report);
      comparison = compareBenchmarkReports(report, baseline);
    }
  }

  // 在可选复测完成之后再写 --out，保证保存的文件证据与最终控制台/对比结论完全一致！
  if (!opts.compareOnly && opts.out) {
    const target = path.resolve(opts.out);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(report, null, 2), 'utf8');
  }

  const output = comparison ? { report, health, comparison, retried } : { ...report, health };
  console.log(JSON.stringify(output, null, 2));
  // 即使未传入基线，只要发生运行错误/超时/503 或突破绝对目标阈值，仍必须返回非零退出码阻断
  if (!health.ok || (comparison && !comparison.ok)) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[perfBenchmark] 失败:', err.message);
    process.exit(1);
  });
}

module.exports = {
  PERF_TARGETS_MS,
  percentile,
  summarizeSamples,
  validateBaselineReport,
  validateConcurrentResults,
  evaluateReportHealth,
  compareBenchmarkReports,
  runDryRunBenchmarks,
};

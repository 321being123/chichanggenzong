// @test-tier: pure
'use strict';

/**
 * 独立性能基准对比门禁单元测试（B）
 */

const assert = require('assert');
const {
  percentile,
  compareBenchmarkReports,
  runDryRunBenchmarks,
} = require('../scripts/perfBenchmark');

async function main() {
  // 1. 分位数计算
  assert.strictEqual(percentile([10, 20, 30, 40, 50], 50), 30);
  assert.strictEqual(percentile([10, 20, 30, 40, 50], 95), 50);

  // 2. <10% 记录(ok)、10-20% 告警(warn)、>20% 阻断(fail_regression)
  const baseline = {
    scenarios: {
      stock_selection_cache_hit: { p95Ms: 100 },
      bond_list_cached: { p95Ms: 200 },
      indices_history_cached: { p95Ms: 300 },
    },
  };
  const current = {
    scenarios: {
      stock_selection_cache_hit: { p95Ms: 105 },   // +5% -> ok
      bond_list_cached: { p95Ms: 230 },            // +15% -> warn
      indices_history_cached: { p95Ms: 390 },      // +30% -> fail_regression
    },
  };
  const cmp = compareBenchmarkReports(current, baseline);
  assert.strictEqual(cmp.ok, false, '退化 > 20% 必须阻断发布');
  assert.strictEqual(cmp.warnings, 1);
  assert.strictEqual(cmp.failures, 1);
  assert.strictEqual(cmp.checks.find((c) => c.scenario === 'stock_selection_cache_hit').verdict, 'ok');
  assert.strictEqual(cmp.checks.find((c) => c.scenario === 'bond_list_cached').verdict, 'warn');
  assert.strictEqual(cmp.checks.find((c) => c.scenario === 'indices_history_cached').verdict, 'fail_regression');

  // 3. 出现错误 / 超时 / 503 直接 hard_fail
  const hard = compareBenchmarkReports({
    scenarios: { stock_selection_4way_concurrent: { p95Ms: 100, errors: 0, timeouts: 0, status503: 1 } },
  }, { scenarios: { stock_selection_4way_concurrent: { p95Ms: 100 } } });
  assert.strictEqual(hard.ok, false);
  assert.strictEqual(hard.checks[0].verdict, 'hard_fail');

  // 4. 无效基线（如普通 package.json / 空 scenarios）与异常值/缺场景/空比较必须全部拒绝
  assert.throws(() => compareBenchmarkReports(current, { name: 'portfolio-server', version: '0.9.7.3' }), /scenarios/);
  assert.throws(() => compareBenchmarkReports(current, { scenarios: {} }), /为空/);
  assert.throws(() => compareBenchmarkReports({ scenarios: { a: { p95Ms: 'abc', count: 5 } } }, { scenarios: { a: { p95Ms: 10, count: 5 } } }), /非负有限数字/);
  assert.throws(() => compareBenchmarkReports({ scenarios: { a: { p95Ms: true, count: 5 } } }, { scenarios: { a: { p95Ms: 10, count: 5 } } }), /非负有限数字/);
  assert.throws(() => compareBenchmarkReports({ scenarios: { a: { p95Ms: -1, count: 5 } } }, { scenarios: { a: { p95Ms: 10, count: 5 } } }), /非负有限数字/);
  assert.throws(() => compareBenchmarkReports({ scenarios: { a: { p95Ms: 10, count: 0 } } }, { scenarios: { a: { p95Ms: 10, count: 5 } } }), /正整数/);
  assert.throws(() => compareBenchmarkReports({ scenarios: { a: { p95Ms: 10, count: 5 } } }, { scenarios: { a: { p95Ms: 10, count: 0 } } }), /正整数/);
  const missingScenario = compareBenchmarkReports({ scenarios: { a: { p95Ms: 10, count: 5 } } }, { scenarios: { a: { p95Ms: 10, count: 5 }, b: { p95Ms: 10, count: 5 } } });
  assert.strictEqual(missingScenario.ok, false, '基线场景在当前报告缺失必须失败');
  assert.ok(missingScenario.checks.some((c) => c.scenario === 'b' && c.verdict === 'fail_missing_scenario'));
  const noOverlap = compareBenchmarkReports({ scenarios: { a: { p95Ms: 10, count: 5 } } }, { scenarios: { b: { p95Ms: 10, count: 5 } } });
  assert.strictEqual(noOverlap.ok, false, '无重叠场景的空比较严禁返回 ok=true');
  assert.ok(noOverlap.checks.some((c) => c.verdict === 'invalid_baseline'), '应明确包含 invalid_baseline 判定');

  // 5. P1-03：小基数毫秒级噪声（0.09ms -> 0.11ms, +22.22% 但仅 +0.02ms）不得误报阻断；真实退化（5ms -> 15ms）仍必须阻断
  const tinyNoise = compareBenchmarkReports({
    scenarios: { stock_selection_cache_hit: { p95Ms: 0.11, count: 10 } },
  }, {
    scenarios: { stock_selection_cache_hit: { p95Ms: 0.09, count: 10 } },
  });
  assert.strictEqual(tinyNoise.ok, true, '小基数 0.02ms 抖动不得误判为性能退化');
  assert.strictEqual(tinyNoise.checks[0].verdict, 'ok');

  const realSmallBaseReg = compareBenchmarkReports({
    scenarios: { stock_selection_cache_hit: { p95Ms: 15, count: 10 } },
  }, {
    scenarios: { stock_selection_cache_hit: { p95Ms: 5, count: 10 } },
  });
  assert.strictEqual(realSmallBaseReg.ok, false, '超过绝对差值与相对阈值必须阻断');
  assert.strictEqual(realSmallBaseReg.regressionCount, 1);
  assert.strictEqual(realSmallBaseReg.hardErrorCount, 0);

  // 6. P1-03：无基线健康校验（evaluateReportHealth）遇到错误/超时/503 或超目标必须失败
  const { evaluateReportHealth } = require('../scripts/perfBenchmark');
  const unhealthy = evaluateReportHealth({
    scenarios: { stock_selection_4way_concurrent: { p95Ms: 2, count: 5, errors: 5, timeouts: 0, status503: 0 } },
  });
  assert.strictEqual(unhealthy.ok, false, '无基线出现运行错误必须判定失败');
  assert.strictEqual(unhealthy.hardErrorCount, 1);
  const healthy = evaluateReportHealth({
    scenarios: { stock_selection_4way_concurrent: { p95Ms: 2, count: 5, errors: 0, timeouts: 0, status503: 0 } },
  });
  assert.strictEqual(healthy.ok, true);

  // 7. F-02：并发返回内容正确性校验（拒绝错市场键、负数总量与 null）
  const { validateConcurrentResults } = require('../scripts/perfBenchmark');
  const expectedKeys = ['CN:v2', 'CN:graham', 'HK:v2', 'HK:graham'];
  assert.strictEqual(validateConcurrentResults(expectedKeys, expectedKeys.map((key) => ({ value: { key, total: 5000 } })), 5000), true);
  assert.strictEqual(validateConcurrentResults(expectedKeys, expectedKeys.map((key) => ({ value: { key: 'WRONG', total: 5000 } })), 5000), false, '错市场键必须判失败');
  assert.strictEqual(validateConcurrentResults(expectedKeys, expectedKeys.map((key) => ({ value: { key, total: -1 } })), 5000), false, '负数总量必须判失败');
  assert.strictEqual(validateConcurrentResults(expectedKeys, [null, null, null, null], 5000), false, 'null 结果必须判失败');

  // 8. dry-run 本地基准真实跑通且零错误，且包含预热、稳健 p50 默认比较与环境信息
  const dry = await runDryRunBenchmarks(5);
  assert.ok(dry.scenarios.stock_selection_cache_hit.p95Ms < 500);
  assert.strictEqual(dry.scenarios.stock_selection_4way_concurrent.errors, 0);
  assert.ok(dry.warmup >= 1, 'dry-run 应启用预热');
  assert.ok(dry.env && dry.env.cpuCount >= 1, 'dry-run 应记录环境元数据');
  const cmpMode = compareBenchmarkReports(
    { scenarios: { cache_write_5k_payload: { p50Ms: 3, p95Ms: 12, count: 15 } } },
    { scenarios: { cache_write_5k_payload: { p50Ms: 3, p95Ms: 3, count: 15 } } }
  );
  assert.strictEqual(cmpMode.metric, 'p50', '默认版本对比应使用稳健中位数 p50');
  assert.strictEqual(cmpMode.ok, true, '单次 p95 毛刺（p50 未变且未超目标）不得误报退化');

  // 9. F-02：p95 合法时仍必须独立校验 p50Ms 非法值（禁止放行 NaN%）
  assert.throws(() => compareBenchmarkReports(
    { scenarios: { a: { p50Ms: 'abc', p95Ms: 10, count: 5 } } },
    { scenarios: { a: { p50Ms: 5, p95Ms: 10, count: 5 } } }
  ), /p50Ms/);
  assert.throws(() => compareBenchmarkReports(
    { scenarios: { a: { p50Ms: 5, p95Ms: 10, count: 5 } } },
    { scenarios: { a: { p50Ms: null, p95Ms: 10, count: 5 } } }
  ), /p50Ms/);
  assert.throws(() => compareBenchmarkReports(
    { scenarios: { a: { p50Ms: -1, p95Ms: 10, count: 5 } } },
    { scenarios: { a: { p50Ms: 5, p95Ms: 10, count: 5 } } }
  ), /p50Ms/);

  console.log('PASS perf-benchmark-compare.test.js: 9/9');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

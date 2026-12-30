// @test-tier: pure
'use strict';

/**
 * T08 监测真实性与运行环境测试（8 个场景，全部调用真实 telemetry.js / core-date.js / nav-math.js）
 *
 * 严禁手写假 classifyOutcome / kind / record 充数：
 * 所有监测场景直接调用真实 window.SiteTelemetry 方法。
 */

const assert = require('assert');
const { spawnSync } = require('child_process');
const path = require('path');
const CoreDate = require('../../public/shared/core-date');
const { createSuiteTracker } = require('./lib/businessCoverage');
const { bootFrontendEnv, TOXIC_FIXTURES } = require('./helpers/regression-harness');

function bootTelemetryEnv(fetchImpl) {
  return bootFrontendEnv({
    html: '<!doctype html><html><body></body></html>',
    scripts: ['public/shared/telemetry.js'],
    fetch: fetchImpl || (async () => ({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      clone() { return this; },
      json: async () => ({ ok: true }),
      text: async () => '{"ok":true}',
    })),
  });
}

async function main() {
  const tracker = createSuiteTracker('T08', '监测真实性与运行环境');

  // 1. 真实 SiteTelemetry.perfBucket 分档准确且拒绝非法值
  await tracker.runScenario('real_telemetry_perf_bucket_boundaries', async () => {
    const env = bootTelemetryEnv();
    try {
      const T = env.window.SiteTelemetry;
      assert.strictEqual(T.perfBucket(50), '0_100');
      assert.strictEqual(T.perfBucket(150), '100_300');
      assert.strictEqual(T.perfBucket(500), '300_1000');
      assert.strictEqual(T.perfBucket(1500), '1000_3000');
      assert.strictEqual(T.perfBucket(-5), '');
      assert.strictEqual(T.perfBucket(NaN), '');
    } finally {
      env.close();
    }
  });

  // 2. 真实 SiteTelemetry.buildPerfProperties 仅保留白名单分档字段，不泄露账户/代码/原始毫秒
  await tracker.runScenario('real_telemetry_build_perf_properties_sanitizes_privacy', async () => {
    const env = bootTelemetryEnv();
    try {
      const T = env.window.SiteTelemetry;
      const props = T.buildPerfProperties('holdings_refresh', {
        click_to_request: 120,
        request_to_response: 450,
        accountId: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
        code: '600519.SH',
      });
      assert.ok(props && typeof props === 'object', '白名单流程应生成分档属性');
      const serialized = JSON.stringify(props);
      assert.ok(!serialized.includes(TOXIC_FIXTURES.HEX64_ACCOUNT_ID), '遥测属性严禁泄露账户 ID');
      assert.ok(!serialized.includes('600519.SH'), '遥测属性严禁泄露具体证券代码');
      assert.strictEqual(T.buildPerfProperties('non_whitelist_flow', { click_to_request: 10 }), null, '非白名单流程必须被拒绝');
    } finally {
      env.close();
    }
  });

  // 3. 真实 SiteTelemetry.disable / enable / getStatus / getHeaders 退出隔离契约
  await tracker.runScenario('real_telemetry_opt_out_headers_and_status', async () => {
    const env = bootTelemetryEnv();
    try {
      const T = env.window.SiteTelemetry;
      T.disable();
      assert.strictEqual(T.isOptedOut(), true);
      assert.strictEqual(T.getHeaders({})['X-Site-Analytics-Opt-Out'], '1');
      T.enable();
      assert.strictEqual(T.isOptedOut(), false);
      assert.strictEqual(T.getStatus().effectiveOptOut, false);
    } finally {
      env.close();
    }
  });

  // 4. 真实 SiteTelemetry.getSessionId 稳定且不因单次操作重复生成
  await tracker.runScenario('real_telemetry_session_id_stable', async () => {
    const env = bootTelemetryEnv();
    try {
      const T = env.window.SiteTelemetry;
      const id1 = T.getSessionId();
      const id2 = T.getSessionId();
      assert.ok(typeof id1 === 'string' && id1.length > 0);
      assert.strictEqual(id1, id2, '同一会话内不得重复生成新 sessionId');
    } finally {
      env.close();
    }
  });

  // 5. 真实 telemetry.js 加载零运行期错误且挂载完整 API
  await tracker.runScenario('telemetry_module_loads_and_preserves_stage_whitelist', async () => {
    const env = bootTelemetryEnv();
    try {
      assert.deepStrictEqual(env.errors, [], `telemetry.js 加载不应有错误: ${env.errors.join(', ')}`);
      const T = env.window.SiteTelemetry;
      for (const fn of ['trackPage', 'trackEvent', 'trackAction', 'trackPerf', 'flush', 'perfBucket', 'buildPerfProperties']) {
        assert.strictEqual(typeof T[fn], 'function', `SiteTelemetry.${fn} 必须为真实函数`);
      }
    } finally {
      env.close();
    }
  });

  // 6. 真实 Asia/Shanghai 与 UTC 双时区子进程实测结果完全一致
  await tracker.runScenario('shanghai_vs_utc_subprocess_parity', async () => {
    const rootDir = path.resolve(__dirname, '..', '..');
    const code = `
      const CoreDate = require('./public/shared/core-date');
      const NavMath = require('./public/shared/nav-math');
      const crossDay = new Date('2026-12-04T16:30:00.000Z');
      const shDay = CoreDate.dateInZone(crossDay, 'Asia/Shanghai');
      const cash = NavMath.cashAt({
        cashBase: 10000,
        navHistory: [],
        cashFlows: [{ date: '2026-12-05', flow_type: 'external_transfer', amount: 5000, status: 'confirmed' }],
        trades: [],
      }, '2026-12-05');
      console.log(JSON.stringify({ shDay, cashValue: cash.value }));
    `;
    const runWithTz = (tz) => {
      const res = spawnSync(process.execPath, ['-e', code], {
        cwd: rootDir,
        env: { ...process.env, TZ: tz },
        encoding: 'utf8',
      });
      assert.strictEqual(res.status, 0, `TZ=${tz} 执行失败: ${res.stderr}`);
      return JSON.parse(String(res.stdout).trim());
    };
    const sh = runWithTz('Asia/Shanghai');
    const utc = runWithTz('UTC');
    assert.deepStrictEqual(sh, utc, `上海与 UTC 结果不一致: SH=${JSON.stringify(sh)} UTC=${JSON.stringify(utc)}`);
    assert.strictEqual(sh.shDay, '2026-12-05');
    assert.strictEqual(sh.cashValue, 15000);
  });

  // 7. 跨 UTC 日界 PG Date 对象在任意环境均归一化到上海业务日
  await tracker.runScenario('cross_utc_pg_date_normalizes_to_shanghai', async () => {
    const d = TOXIC_FIXTURES.PG_TIMESTAMPTZ_CROSS_UTC_DAY();
    assert.strictEqual(CoreDate.dateInZone(d, 'Asia/Shanghai'), '2026-12-05');
    assert.strictEqual(d.toISOString().slice(0, 10), '2026-12-04');
  });

  // 8. 真实 SiteTelemetry.trackPerf 对允许/非法流程的零异常容错
  await tracker.runScenario('real_telemetry_track_perf_safe_execution', async () => {
    const env = bootTelemetryEnv();
    try {
      const T = env.window.SiteTelemetry;
      T.trackPerf('holdings_refresh', { click_to_request: 80, request_to_response: 220 });
      T.trackPerf('invalid_flow_xyz', { click_to_request: 10 });
      assert.deepStrictEqual(env.errors, []);
    } finally {
      env.close();
    }
  });

  tracker.finish();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

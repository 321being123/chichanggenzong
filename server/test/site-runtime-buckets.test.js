// @test-tier: pure
// 运行时长互斥分桶：1 秒以上细分到 1/2/3/5/10/30 秒；网关日志采集与应用统计共用同一分桶；
// 历史粗桶 gte1000 单列计数；运行看板展示分桶、样本数、缺失率与服务版本。
const assert = require('assert');
process.env.SITE_ANALYTICS_SECRET = 'a'.repeat(32);
const analytics = require('../services/siteAnalytics');
const { parseNginxLine } = require('../services/nginxRuntimeCollector');
const { bootFrontendEnv } = require('./helpers/regression-harness');

// A. 分桶边界：左闭右开
const boundaryCases = [
  [0, 'lt100'], [99, 'lt100'], [100, 'ms100_499'], [499, 'ms100_499'], [500, 'ms500_999'],
  [999, 'ms500_999'], [1000, 'ms1000_1999'], [1999, 'ms1000_1999'], [2000, 'ms2000_2999'],
  [2999, 'ms2000_2999'], [3000, 'ms3000_4999'], [4999, 'ms3000_4999'], [5000, 'ms5000_9999'],
  [9999, 'ms5000_9999'], [10000, 'ms10000_29999'], [29999, 'ms10000_29999'], [30000, 'gte30000'],
  [120000, 'gte30000'],
];
boundaryCases.forEach(([ms, expected]) => {
  assert.strictEqual(analytics.durationBucketKey(ms), expected, `${ms} 毫秒应落入 ${expected}`);
});
assert.deepStrictEqual(Object.keys(analytics.emptyDurationBuckets()),
  ['lt100', 'ms100_499', 'ms500_999', 'ms1000_1999', 'ms2000_2999', 'ms3000_4999', 'ms5000_9999', 'ms10000_29999', 'gte30000']);

// B. 网关日志解析使用同一分桶，不再写入历史粗桶
const slowLine = (seconds) => `2026-12-20T10:00:00+08:00 rid=abc "GET /api/data/demo HTTP/2.0" status=200 request_time=${seconds} upstream_connect_time=0.001 upstream_response_time=${seconds} bytes=10 gzip_ratio=- protocol=http/2 ssl_protocol=- ssl_session_reused=-`;
const line3 = parseNginxLine(slowLine(3.6));
assert.ok(line3, '3.6 秒的网关日志行应可解析');
assert.strictEqual(line3.durationBuckets.ms3000_4999, 1, '3.6 秒应落入 3–5 秒互斥桶');
assert.strictEqual(line3.durationBuckets.gte1000, undefined, '新采集不得再写历史粗桶 gte1000');
assert.strictEqual(analytics.countSlowRequests(line3.durationBuckets), 1, '新细桶必须计入 ≥1 秒慢请求数');
const line20 = parseNginxLine(slowLine(20.5));
assert.strictEqual(line20.durationBuckets.ms10000_29999, 1, '20.5 秒应落入 10–30 秒互斥桶');

// C. 历史粗桶与明细桶相加不重叠、不遗漏
assert.strictEqual(analytics.countSlowRequests({ gte1000: 4 }), 4, '历史粗桶必须继续计入慢请求总数');
assert.strictEqual(analytics.countSlowRequests({ ms1000_1999: 2, gte30000: 1, gte1000: 3 }), 6, '历史粗桶与新细桶相加');
assert.strictEqual(analytics.countSlowRequests({ lt100: 9, ms100_499: 3 }), 0, '1 秒以内不得计入慢请求');

// C2. 百分位：历史粗桶无上界，分位落入不可估区间必须返回 null（未知），不得把下界 1000 当上界
assert.strictEqual(analytics.percentileFromBuckets({ gte1000: 99, ms10000_29999: 1 }, 0.95), null,
  '99 个粗桶加 1 个 10–30 秒样本的 P95 不可估，必须为未知');
assert.strictEqual(analytics.percentileFromBuckets({ gte30000: 10 }, 0.95), null, '全部落在 30 秒以上桶时上界未知');
assert.strictEqual(analytics.percentileFromBuckets({ lt100: 96, gte1000: 4 }, 0.95), 50, 'P95 落在可估桶内不受粗桶影响');
assert.strictEqual(analytics.percentileFromBuckets({ lt100: 90, ms1000_1999: 10 }, 0.95), 1500, '全细桶时按既有口径返回');

// D. 运行看板真实渲染：分桶文本、样本数/缺失率、版本、历史粗桶单列
const env = bootFrontendEnv({ html: '<!DOCTYPE html><html><body></body></html>', scripts: ['shared/analytics-catalog.js', 'js/admin-analytics.js'] });
try {
  const html = env.window.analyticsRuntimeHtml({
    range: '30d', coverage: { status: 'complete' }, dependency: {}, rows: [], errorRoutes: [],
    process: { rss_mb: 128, version: '0.9.6.55' },
    summary: [{
      layer: 'nginx', request_count: 100, status_429: 1, status_5xx: 0, p50_ms: 50, p95_ms: 30000,
      slow_requests: 9, sample_rows: 20, partial_rows: 2,
      duration_buckets: { lt100: 80, ms100_499: 8, ms500_999: 3, ms1000_1999: 2, ms2000_2999: 1, ms3000_4999: 1, ms5000_9999: 1, ms10000_29999: 3, gte30000: 1, gte1000: 4 },
    }],
  });
  assert.ok(html.includes('慢请求分布（互斥'), '运行汇总必须展示互斥慢请求分布列');
  assert.ok(html.includes('1–2秒 2') && html.includes('10–30秒 3') && html.includes('30秒以上 1'), '各互斥桶数量必须原样呈现');
  assert.ok(html.includes('历史粗桶（≥1秒，不可细分）4'), '历史粗桶必须单列，不与新细桶混算');
  assert.ok(html.includes('样本缺失率') && html.includes('10.0%'), '必须按样本行数与不完整行计算缺失率');
  assert.ok(html.includes('服务版本：0.9.6.55'), '运行看板必须标明服务版本');
} finally {
  env.close();
}

// E. F-06 路径脱敏：账户名（含中文）必须归并成占位符，专用日志不得残留真实账户名
assert.strictEqual(analytics.normalizedRoute('/api/accounts/我的账户/nav/2026-12-21'), '/api/accounts/:account/nav/:date');
assert.strictEqual(analytics.normalizedRoute('/api/data/我的账户'), '/api/data/:account');
assert.ok(analytics.normalizedRoute('/api/accounts/我的账户/nav/2026-12-21').indexOf('我的账户') < 0, '归一化路径不得包含账户名');
console.log('site-runtime-buckets: 互斥分桶边界、网关日志解析、历史粗桶兼容、路径脱敏与看板渲染通过');

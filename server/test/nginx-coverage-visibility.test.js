// @test-tier: pure
// 12.2 网关日志采集覆盖缺口可见化：未配置/不可读/首次尾部/轮转/解析不完整必须在系统健康页明确显示。
const assert = require('assert');
const { bootFrontendEnv } = require('./helpers/regression-harness');
const { statusPayload } = require('../services/nginxRuntimeCollector');

// A. 采集状态载荷带状态与时间戳（无请求/数据库依赖）
const payload = statusPayload('unavailable', { statusError: 'ENOENT' });
assert.strictEqual(payload.status, 'unavailable');
assert.strictEqual(payload.statusError, 'ENOENT');
assert.ok(Number.isFinite(new Date(payload.statusAt).getTime()), 'statusAt 必须是可解析时间');

// B. 健康页按真实脚本渲染各采集状态
const env = bootFrontendEnv({
  html: '<!DOCTYPE html><html><body></body></html>',
  scripts: ['shared/analytics-catalog.js', 'js/admin-analytics.js'],
});
function healthHtml(config, nginxCursor) {
  return env.window.analyticsHealthHtml({
    range: '30d',
    coverage: { status: 'complete' },
    config: Object.assign({ enabled: true, secretConfigured: true, retentionDays: 30 }, config || {}),
    events: {}, runtime: {}, dependency: {}, budgets: [], circuits: [],
    datasets: [], quality: [], jobs: [], alerts: [],
    nginxCursor: nginxCursor,
  });
}
try {
  const unconfigured = healthHtml({ nginxConfigured: false }, null);
  assert.ok(unconfigured.indexOf('未配置') >= 0, '未配置网关日志时健康页必须明确显示未配置');
  assert.ok(unconfigured.indexOf('本层无采样') >= 0, '未配置时必须说明本层无采样，不能让人误以为网关耗时正常');

  const unavailable = healthHtml({ nginxConfigured: true }, {
    last_error: '', cursor_payload: { status: 'unavailable', statusError: 'ENOENT: 无此文件', statusAt: '2026-12-20T15:00:00.000Z' },
  });
  assert.ok(unavailable.indexOf('日志不可读') >= 0, '不可读必须显示为缺口');
  assert.ok(unavailable.indexOf('ENOENT') >= 0, '必须展示不可读原因');
  assert.ok(unavailable.indexOf('状态更新') >= 0, '必须展示状态更新时间');

  const rotated = healthHtml({ nginxConfigured: true }, {
    last_error: '',
    cursor_payload: { status: 'rotated_gap', generation: 2, offset: 1048576, lastReadAt: '2026-12-20T15:01:00.000Z' },
  });
  assert.ok(rotated.indexOf('旧文件尾部未核对') >= 0, '轮转漏段必须由状态字段本身显示为缺口，不能只显示已建立');
  assert.ok(rotated.indexOf('轮转代数 2') >= 0, '必须显示轮转代数');
  assert.ok(rotated.indexOf('已读字节') >= 0, '必须显示已读偏移');
  const rotatedWithNote = healthHtml({ nginxConfigured: true }, {
    last_error: '日志文件已轮转，旧文件尾部未核对',
    cursor_payload: { status: 'rotated_gap', generation: 2, offset: 1048576 },
  });
  assert.ok(rotatedWithNote.indexOf('提示：日志文件已轮转') >= 0, '必须同时保留游标提示文字');

  const tail = healthHtml({ nginxConfigured: true }, {
    last_error: '', cursor_payload: { status: 'initialized_at_tail', offset: 100, generation: 0 },
  });
  assert.ok(tail.indexOf('首次从文件尾部开始') >= 0 && tail.indexOf('历史日志未采集') >= 0, '首次尾部开始必须标明历史未采集');

  const partial = healthHtml({ nginxConfigured: true }, {
    last_error: '有3行日志无法解析',
    cursor_payload: { status: 'partial', offset: 2048, generation: 1, lastReadAt: '2026-12-20T15:02:00.000Z', lastParseFailures: 3 },
  });
  assert.ok(partial.indexOf('部分日志行无法解析') >= 0, '部分行解析失败必须显示覆盖不完整');
  assert.ok(partial.indexOf('上次无法解析 3 行') >= 0, '必须显示无法解析行数');
  assert.ok(partial.indexOf('有3行日志无法解析') >= 0, '必须同时保留游标提示');

  const ok = healthHtml({ nginxConfigured: true }, {
    last_error: '', cursor_payload: { status: 'ok', offset: 4096, generation: 1, lastReadAt: '2026-12-20T15:03:00.000Z' },
  });
  assert.ok(ok.indexOf('正常读取') >= 0, '正常状态应显示正常读取');
} finally {
  env.close();
}

console.log('nginx-coverage-visibility: 未配置/不可读/首次尾部/轮转/部分解析与正常状态渲染通过');

// @test-tier: pure
// 12.2 Nginx 专用计时日志：只写规范化路径与时长/状态/字节（不含查询串）；部署脚本建目录、授权与轮转；
// 现有采集器可直接解析该格式。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { parseNginxLine } = require('../services/nginxRuntimeCollector');

const root = path.resolve(__dirname, '../..');
for (const file of ['deploy/nginx-portfolio.conf', 'deploy/nginx-portfolio-http.conf']) {
  const conf = fs.readFileSync(path.join(root, file), 'utf8');
  assert.ok(conf.includes('log_format portfolio_metric'), file + ' 必须定义专用计时日志格式');
  const metricLine = conf.slice(conf.indexOf('log_format portfolio_metric'), conf.indexOf(';', conf.indexOf('log_format portfolio_metric')));
  assert.ok(metricLine.includes('"$request_method $uri"'), file + ' 专用日志路径必须使用 $uri（不含查询串）');
  assert.ok(metricLine.includes('rid=$request_id') && metricLine.includes('status=$status')
    && metricLine.includes('request_time=$request_time') && metricLine.includes('bytes=$body_bytes_sent'),
    file + ' 专用日志必须包含请求号/状态/耗时/字节');
  assert.ok(!metricLine.includes('$request"') && !metricLine.includes('$request_uri'), file + ' 专用日志不得写原始路径或查询串');
  assert.ok(conf.includes('access_log /var/log/portfolio-timing/access.log portfolio_metric;'),
    file + ' 必须写入专用目录');
  assert.ok(conf.includes('access_log /var/log/nginx/portfolio_access.log portfolio_timing;'),
    file + ' 原有受控访问日志保留，不得被替换');
}
const deployScript = fs.readFileSync(path.join(root, 'deploy/deploy_password.py'), 'utf8');
assert.ok(deployScript.includes('/var/log/portfolio-timing') && deployScript.includes('u:portfolio-app:r--')
  && deployScript.includes('setfacl -d') && deployScript.includes('portfolio-timing.logrotate')
  && deployScript.includes('NGINX_ACCESS_LOG_PATH=/var/log/portfolio-timing/access.log'),
  '部署脚本必须创建专用目录、授予应用只读权限、安装轮转并设置采集路径');
const logrotate = fs.readFileSync(path.join(root, 'deploy/portfolio-timing.logrotate'), 'utf8');
assert.ok(logrotate.includes('/var/log/portfolio-timing/access.log') && logrotate.includes('rotate 14')
  && logrotate.includes('USR1'), '轮转配置必须覆盖专用日志并通知 Nginx 重开文件');

// 采集器解析真实专用日志行（路径带查询串时不泄露，因为模板只写 $uri）
const parsed = parseNginxLine('2026-12-21T10:00:00+08:00 rid=0123456789abcdef0123456789abcdef "GET /api/data/demo" status=200 request_time=3.600 bytes=128');
assert.ok(parsed, '采集器必须能解析专用日志行');
assert.strictEqual(parsed.routeKey, '/api/data/:account', '路径必须规范化为路由模板');
assert.strictEqual(parsed.durationBuckets.ms3000_4999, 1, '专用日志耗时必须进入互斥分桶');
assert.strictEqual(parsed.requestKind, 'api');
console.log('nginx-dedicated-timing-log: 专用日志格式、部署授权、轮转与采集解析通过');

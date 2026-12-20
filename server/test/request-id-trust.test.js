// @test-tier: pure
// 请求号统一：只采信本机反代传入的 Nginx $request_id，其余重新生成；两份 Nginx 模板都必须透传该头。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { requestId } = require('../middleware/errorHandler');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NGINX_ID = '0123456789abcdef0123456789abcdef';

function runMiddleware(headers, remoteAddress) {
  const req = { headers: headers || {}, method: 'GET', path: '/x' };
  if (remoteAddress !== undefined) req.socket = { remoteAddress };
  const headersOut = {};
  const res = {
    setHeader: (name, value) => { headersOut[String(name).toLowerCase()] = value; },
    json: function (body) { return body; },
  };
  requestId(req, res, () => {});
  return { req, res, headersOut };
}

// A. 真实中间件行为
const proxied = runMiddleware({ 'x-request-id': NGINX_ID }, '127.0.0.1');
assert.strictEqual(proxied.req.id, NGINX_ID, '回环反代传入的 32 位十六进制请求号应沿用');
assert.strictEqual(proxied.headersOut['x-request-id'], NGINX_ID, '响应头应回传同一请求号');

const proxiedIpv6 = runMiddleware({ 'x-request-id': NGINX_ID }, '::1');
assert.strictEqual(proxiedIpv6.req.id, NGINX_ID, 'IPv6 回环反代也应沿用');

const spoofedRemote = runMiddleware({ 'x-request-id': NGINX_ID }, '203.0.113.9');
assert.notStrictEqual(spoofedRemote.req.id, NGINX_ID, '非回环来源不得沿用客户端传入的请求号');
assert.ok(UUID_RE.test(spoofedRemote.req.id), '非回环来源应重新生成 UUID 请求号');
assert.strictEqual(spoofedRemote.headersOut['x-request-id'], spoofedRemote.req.id, '响应头应回传实际使用的请求号');

const malformed = runMiddleware({ 'x-request-id': 'rid-abc"><script>' }, '127.0.0.1');
assert.notStrictEqual(malformed.req.id, 'rid-abc"><script>', '格式异常的请求号必须丢弃');
assert.ok(UUID_RE.test(malformed.req.id), '格式异常的请求号应重新生成');

const missingSocket = runMiddleware({ 'x-request-id': NGINX_ID });
assert.notStrictEqual(missingSocket.req.id, NGINX_ID, '无法确认来源的连接不得沿用传入请求号');
assert.ok(UUID_RE.test(missingSocket.req.id), '无法确认来源时应重新生成');

const noHeader = runMiddleware({}, '127.0.0.1');
assert.ok(UUID_RE.test(noHeader.req.id), '未传请求号时应生成新值');

const upper = runMiddleware({ 'x-request-id': NGINX_ID.toUpperCase() }, '127.0.0.1');
assert.strictEqual(upper.req.id, NGINX_ID, '大写十六进制应归一为小写后沿用');

// B. 两份 Nginx 模板必须在每个代理 location 传 $request_id，且不直通客户端头
['nginx-portfolio.conf', 'nginx-portfolio-http.conf'].forEach(file => {
  const conf = fs.readFileSync(path.resolve(__dirname, '..', '..', 'deploy', file), 'utf8');
  const connectionCount = (conf.match(/proxy_set_header Connection "";/g) || []).length;
  const ridCount = (conf.match(/proxy_set_header X-Request-Id \$request_id;/g) || []).length;
  assert.ok(connectionCount >= 6, file + ' 代理 location 数量异常');
  assert.strictEqual(ridCount, connectionCount, file + ' 的每个代理 location 都必须传 X-Request-Id $request_id');
  assert.ok(!conf.includes('$http_x_request_id'), file + ' 不得直通客户端自带请求号');
});

console.log('request-id-trust: 受信反代请求号沿用、伪造与格式异常丢弃、模板透传一致通过');

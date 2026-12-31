const assert = require('assert');
const { EventEmitter } = require('events');
const https = require('https');
const original = https.request;
let nextResponse = { status: 200, body: JSON.stringify({ code: 0, data: { fields: ['date'], items: [['20200102']] } }) };
let captured;
https.request = (url, options, callback) => {
  const req = new EventEmitter();
  req.write = body => { captured = { url, options, body: JSON.parse(body) }; };
  req.destroy = () => {};
  req.end = () => {
    const response = new EventEmitter(); response.statusCode = nextResponse.status; response.setEncoding = () => {};
    callback(response);
    process.nextTick(() => { response.emit('data', nextResponse.body); response.emit('end'); });
  };
  return req;
};
const source = require('../services/tushareHealthSource');
(async () => {
  try {
    const result = await source.readTushareHealth('test-only', 'trade_cal', { params: { exchange: 'SSE' }, fields: 'date' });
    assert.strictEqual(result.data_count, 1);
    assert.strictEqual(result.returned_data.items[0][0], '20200102');
    assert.strictEqual(captured.url, 'https://api.tushare.pro');
    assert.strictEqual(captured.options.timeout, 10000);
    assert.deepStrictEqual(captured.body.params, { exchange: 'SSE' });
    nextResponse = { status: 403, body: JSON.stringify({ code: 2002, msg: 'permission' }) };
    await assert.rejects(source.readTushareHealth('test-only', 'trade_cal', { params: {}, fields: '' }), error => error.code === 'PERMISSION_DENIED');
    nextResponse = { status: 200, body: JSON.stringify({ code: -1, msg: '您的token不对，请确认。' }) };
    await assert.rejects(source.readTushareHealth('test-only', 'trade_cal', { params: {}, fields: '' }), error => error.code === 'AUTH_ERROR');
    nextResponse = { status: 200, body: JSON.stringify({ code: 40101, msg: 'Unauthorized' }) };
    await assert.rejects(source.readTushareHealth('test-only', 'trade_cal', { params: {}, fields: '' }), error => error.code === 'AUTH_ERROR');
    nextResponse = { status: 200, body: JSON.stringify({ code: 2002, msg: 'denied' }) };
    await assert.rejects(source.readTushareHealth('test-only', 'trade_cal', { params: {}, fields: '' }), error => error.code === 'PERMISSION_DENIED');
    nextResponse = { status: 200, body: JSON.stringify({ code: 40203, msg: '抱歉，您每分钟最多访问该接口500次' }) };
    await assert.rejects(source.readTushareHealth('test-only', 'daily', { params: {}, fields: 'ts_code,trade_date,close' }), error => error.code === 'RATE_LIMIT');
    nextResponse = { status: 429, body: JSON.stringify({ code: -1, msg: 'too many requests' }) };
    await assert.rejects(source.readTushareHealth('test-only', 'daily', { params: {}, fields: 'ts_code,trade_date,close' }), error => error.code === 'RATE_LIMIT');
    nextResponse = { status: 429, body: 'Too Many Requests' };
    await assert.rejects(source.readTushareHealth('test-only', 'daily', { params: {}, fields: 'ts_code,trade_date,close' }), error => error.code === 'RATE_LIMIT');
    nextResponse = { status: 429, body: '<html><body>429 Rate Limit</body></html>' };
    await assert.rejects(source.readTushareHealth('test-only', 'daily', { params: {}, fields: 'ts_code,trade_date,close' }), error => error.code === 'RATE_LIMIT');
    nextResponse = { status: 429, body: '' };
    await assert.rejects(source.readTushareHealth('test-only', 'daily', { params: {}, fields: 'ts_code,trade_date,close' }), error => error.code === 'RATE_LIMIT');
    nextResponse = { status: 429, body: '<html>Permission denied: too many requests</html>' };
    await assert.rejects(source.readTushareHealth('test-only', 'daily', { params: {}, fields: 'ts_code,trade_date,close' }), error => error.code === 'RATE_LIMIT');
    nextResponse = { status: 429, body: JSON.stringify({ code: 2002, msg: 'permission denied' }) };
    await assert.rejects(source.readTushareHealth('test-only', 'daily', { params: {}, fields: 'ts_code,trade_date,close' }), error => error.code === 'RATE_LIMIT');
    const normalizedArr = source.normalizeReturnedData({ fields: ['ts_code', 'trade_date', 'close'], items: [['000001.SZ', '20200102', [1]]] });
    assert.strictEqual(normalizedArr.items[0][2], null, '非标量数组 [1] 不得压平成字符串 "1"');
    nextResponse = { status: 200, body: '{bad' };
    await assert.rejects(source.readTushareHealth('test-only', 'trade_cal', { params: {}, fields: '' }), /无法解析/);
    console.log('Tushare health source: request, response, permission and malformed data passed');
  } finally { https.request = original; }
})().catch(error => { console.error(error); process.exitCode = 1; });

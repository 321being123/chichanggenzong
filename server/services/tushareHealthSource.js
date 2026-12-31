const https = require('https');
const { classifyTushareUpstreamError } = require('./tushareFormat');

function normalizeReturnedData(data) {
  if (!data || typeof data !== 'object') return null;
  const fields = Array.isArray(data.fields) ? data.fields.slice(0, 20).map(value => String(value).slice(0, 64)) : [];
  const sourceItems = Array.isArray(data.items) ? data.items : [];
  const items = sourceItems.slice(0, 5).map(row => {
    const values = Array.isArray(row) ? row : [];
    return fields.map((field, index) => {
      const value = values[index];
      // F-01：非标量（数组/对象）严禁 String() 压平成看似合法的字符串（如 [1] -> '1'）；统一保留为 null。
      if (value === null || value === undefined || typeof value === 'object') return null;
      if (typeof value === 'number' || typeof value === 'boolean') return value;
      return String(value).slice(0, 120);
    });
  });
  return { fields, items, truncated: sourceItems.length > items.length };
}


function readTushareHealth(token, probeName, probe) {
  const body = JSON.stringify({
    api_name: probeName,
    token,
    params: probe.params,
    fields: probe.fields,
  });
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const request = https.request('https://api.tushare.pro', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: 10000,
    }, response => {
      let responseBody = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { responseBody += chunk; });
      response.on('end', () => {
        // F-08：优先按 HTTP 429/401/403 与共享分类规则处理，杜绝正文关键词覆盖 HTTP 429。
        if (response.statusCode === 429 || response.statusCode === 401 || response.statusCode === 403) {
          const snippet = String(responseBody || '').replace(/\s+/g, ' ').trim().slice(0, 120);
          let parsedBody = null;
          try { parsedBody = JSON.parse(responseBody); } catch (_) { /* 纯文本/HTML/空正文 */ }
          const classified = classifyTushareUpstreamError(parsedBody || { msg: snippet }, response.statusCode, probeName);
          const statusErr = new Error(classified.message || `HTTP ${response.statusCode}`);
          statusErr.code = classified.code;
          statusErr.errorType = classified.errorType;
          statusErr.apiName = probeName;
          return reject(statusErr);
        }
        let payload;
        try { payload = JSON.parse(responseBody); } catch (error) {
          return reject(new Error(`Tushare 返回了无法解析的响应（HTTP ${response.statusCode || '未知'}）`));
        }
        if (response.statusCode !== 200 || !payload || payload.code !== 0) {
          const upstreamCode = payload && payload.code != null ? `（代码 ${payload.code}）` : '';
          const classified = classifyTushareUpstreamError(payload, response.statusCode, probeName);
          const error = new Error(`${classified.message || `HTTP ${response.statusCode || '未知'}`}${upstreamCode}`);
          error.code = classified.code;
          error.errorType = classified.errorType;
          error.apiName = probeName;
          return reject(error);
        }
        const data = payload.data;
        if (!data || typeof data !== 'object') {
          const emptyErr = new Error('Tushare 未返回有效数据集');
          emptyErr.code = 'EMPTY_DATA';
          emptyErr.apiName = probeName;
          return reject(emptyErr);
        }
        if (!Array.isArray(data.fields) || !Array.isArray(data.items)) {
          const structErr = new Error('Tushare 返回的数据结构无效');
          structErr.code = 'INVALID_RESPONSE';
          structErr.apiName = probeName;
          return reject(structErr);
        }
        const expectedFields = String(probe && probe.fields || '')
          .split(',').map(f => f.trim()).filter(Boolean);
        const missingFields = expectedFields.filter(f => !data.fields.includes(f));
        if (missingFields.length) {
          const fieldErr = new Error(`Tushare 探测响应缺少必需字段：${missingFields.join(',')}`);
          fieldErr.code = 'INVALID_RESPONSE';
          fieldErr.apiName = probeName;
          return reject(fieldErr);
        }
        if (data.items.some(row => !Array.isArray(row) || row.length !== data.fields.length)) {
          const rowErr = new Error('Tushare 探测响应列数不一致');
          rowErr.code = 'INVALID_RESPONSE';
          rowErr.apiName = probeName;
          return reject(rowErr);
        }
        if (data.items.length === 0 && !(probe && probe.allowEmpty === true)) {
          const emptyErr = new Error(`Tushare ${probeName} 返回空数据`);
          emptyErr.code = 'EMPTY_DATA';
          emptyErr.apiName = probeName;
          return reject(emptyErr);
        }
        resolve({
          latency_ms: Date.now() - startedAt,
          data_count: data.items.length,
          returned_data: normalizeReturnedData(data),
          api_name: probeName,
        });
      });
    });
    request.on('error', error => reject(new Error(error.message || '网络连接失败')));
    request.on('timeout', () => {
      request.destroy();
      reject(new Error('请求超时（10 秒）'));
    });
    request.write(body);
    request.end();
  });
}


module.exports = { normalizeReturnedData, readTushareHealth };

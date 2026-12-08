// 知识导入 HTTP 取数适配：受控外采与限流读取的唯一落点。
let _undici = null;
function getUndici() {
  if (!_undici) _undici = require('undici');
  return _undici;
}

function safeClose(body) {
  if (!body) return;
  try { if (body.getReader) body.getReader().cancel(); else if (body.destroy) body.destroy(); }
  catch (e) {}
}

// 发起请求并流式读取响应体，超出 maxBytes 或类型不符时提前终止。
// 返回 { ok, status, text() }；网络异常归一为 ok:false。
async function requestWithLimits(url, { dispatcher, signal, headers, method, maxRedirections, maxBytes = 5 * 1024 * 1024, allowedTypes = null } = {}) {
  try {
    const requestOptions = { signal };
    if (headers) requestOptions.headers = headers;
    if (method) requestOptions.method = method;
    if (dispatcher) requestOptions.dispatcher = dispatcher;
    if (maxRedirections !== undefined) requestOptions.maxRedirections = maxRedirections;
    const r = await getUndici().request(url, requestOptions);
    const statusCode = r.statusCode;
    const respHeaders = r.headers || {};
    const ct = (typeof respHeaders['content-type'] === 'string' ? respHeaders['content-type'] : (respHeaders['Content-Type'] || '')).toLowerCase();
    const len = parseInt(respHeaders['content-length'] || '0', 10);
    if (len > maxBytes) { safeClose(r.body); return { ok: false, status: 413, text: () => Promise.resolve('') }; }
    if (allowedTypes && allowedTypes.length && !allowedTypes.some(t => ct.startsWith(t))) {
      safeClose(r.body); return { ok: false, status: 415, text: () => Promise.resolve('') };
    }
    const chunks = [];
    let received = 0;
    const body = r.body;
    if (body && typeof body.getReader === 'function') {
      const reader = body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.length;
        chunks.push(Buffer.from(value));
        if (received > maxBytes) { try { reader.cancel(); } catch (e) {} return { ok: false, status: 413, text: () => Promise.resolve('') }; }
      }
    } else if (body) {
      for await (const chunk of body) {
        received += chunk.length;
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        if (received > maxBytes) { try { body.destroy(); } catch (e) {} return { ok: false, status: 413, text: () => Promise.resolve('') }; }
      }
    }
    const text = Buffer.concat(chunks).toString('utf8');
    return { ok: statusCode >= 200 && statusCode < 300, status: statusCode, text: () => Promise.resolve(text) };
  } catch (e) {
    return { ok: false, status: 0, statusText: 'fetch error', text: () => Promise.resolve(String((e && e.message) || '')) };
  }
}

// 流式拉取受控外链图片字节（最大 maxBytes、严格校验非 SVG 的 image/* 类型）
async function fetchImageBuffer(url, { dispatcher, signal, headers, maxBytes = 5 * 1024 * 1024 } = {}) {
  try {
    const requestOptions = { signal, maxRedirections: 0 };
    if (headers) requestOptions.headers = headers;
    if (dispatcher) requestOptions.dispatcher = dispatcher;
    const r = await getUndici().request(url, requestOptions);
    const statusCode = r.statusCode;
    const respHeaders = r.headers || {};
    if (statusCode < 200 || statusCode >= 300) {
      safeClose(r.body);
      return { ok: false, status: statusCode, buffer: null };
    }
    const ct = String(respHeaders['content-type'] || respHeaders['Content-Type'] || '').toLowerCase();
    const len = parseInt(respHeaders['content-length'] || '0', 10);
    if (len > maxBytes) {
      safeClose(r.body);
      return { ok: false, status: 413, buffer: null };
    }
    if (ct && (!ct.startsWith('image/') || ct.indexOf('svg') >= 0)) {
      safeClose(r.body);
      return { ok: false, status: 415, buffer: null };
    }
    const chunks = [];
    let received = 0;
    const body = r.body;
    if (body) {
      for await (const chunk of body) {
        received += chunk.length;
        if (received > maxBytes) {
          safeClose(body);
          return { ok: false, status: 413, buffer: null };
        }
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
    }
    return { ok: true, status: statusCode, contentType: ct, buffer: Buffer.concat(chunks) };
  } catch (e) {
    return { ok: false, status: 0, buffer: null, error: String((e && e.message) || '') };
  }
}

// 仅读取首跳 3xx Location 响应头（禁用重定向、零响应体下载），供 b23.tv 受控短链解析使用
async function resolveRedirectLocation(url, { dispatcher, signal, headers } = {}) {
  try {
    const requestOptions = {
      method: 'GET',
      signal,
      maxRedirections: 0,
      headers: headers || { 'User-Agent': 'Mozilla/5.0 (compatible; KnowledgeVideoResolver/1.0)' },
    };
    if (dispatcher) requestOptions.dispatcher = dispatcher;
    const r = await getUndici().request(url, requestOptions);
    const statusCode = r.statusCode;
    const location = r.headers && (r.headers.location || r.headers.Location) ? String(r.headers.location || r.headers.Location) : '';
    safeClose(r.body);
    return { ok: statusCode >= 300 && statusCode < 400 && !!location, status: statusCode, location };
  } catch (e) {
    return { ok: false, status: 0, location: '', error: String((e && e.message) || '') };
  }
}

// 仅请求 B 站官方分 P 元数据接口（固定域名与严格 BV 校验，零 SSRF 风险、禁用重定向、流式字节上限）
async function fetchBilibiliPagelist(bvid, { signal, headers } = {}) {
  const cleanBvid = String(bvid || '').trim();
  if (!/^BV[0-9A-Za-z]{10}$/.test(cleanBvid)) {
    return { ok: false, status: 400, payload: null, error: 'invalid_bvid' };
  }
  const url = 'https://api.bilibili.com/x/player/pagelist?bvid=' + encodeURIComponent(cleanBvid);
  const maxBytes = 256 * 1024;
  try {
    const r = await fetch(url, {
      method: 'GET',
      signal,
      redirect: 'error',
      headers: Object.assign({
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        Referer: 'https://www.bilibili.com/',
        Accept: 'application/json',
      }, headers || {}),
    });
    if (!r.ok) {
      safeClose(r.body);
      return { ok: false, status: r.status || 0, payload: null, error: 'upstream_failed' };
    }
    const ct = String(r.headers.get('content-type') || '').toLowerCase();
    if (ct && !ct.startsWith('application/json')) {
      safeClose(r.body);
      return { ok: false, status: 415, payload: null, error: 'invalid_content_type' };
    }
    const len = parseInt(r.headers.get('content-length') || '0', 10);
    if (len > maxBytes) {
      safeClose(r.body);
      return { ok: false, status: 413, payload: null, error: 'payload_too_large' };
    }
    const chunks = [];
    let received = 0;
    if (r.body && typeof r.body.getReader === 'function') {
      const reader = r.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.length;
        if (received > maxBytes) {
          try { reader.cancel(); } catch (_) {}
          return { ok: false, status: 413, payload: null, error: 'payload_too_large' };
        }
        chunks.push(Buffer.from(value));
      }
    }
    const rawText = Buffer.concat(chunks).toString('utf8');
    const payload = JSON.parse(rawText);
    return { ok: true, status: r.status, payload };
  } catch (e) {
    return { ok: false, status: 0, payload: null, error: String((e && e.message) || 'fetch_error') };
  }
}

module.exports = { requestWithLimits, fetchImageBuffer, resolveRedirectLocation, fetchBilibiliPagelist };

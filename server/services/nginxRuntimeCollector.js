// Nginx 访问日志增量采集：复用 ops.sync_cursors 保存文件身份、轮转代数和字节偏移。
// 采集是后台辅助能力，文件不存在或单次解析失败都不能影响 Worker 健康检查。
const fs = require('fs');
const path = require('path');
const { withTransaction } = require('../db/transaction');
const nginxCursorRepository = require('../repositories/nginxCursorRepository');
const { writeRuntimeRows, normalizedRoute, emptyDurationBuckets, durationBucketKey } = require('./siteAnalytics');

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_LINES = 5000;
const SCOPE_KEY = 'site_analytics:nginx';
const DATASET_CODE = 'access_log';

function parseNginxLine(line) {
  const match = String(line || '').match(/^(\S+)\s+rid=\S+\s+"([A-Z]+)\s+([^\s"]+)[^\"]*"\s+status=(\d+)\s+request_time=([\d.]+)\s+[^\n]*?bytes=(\d+)/);
  if (!match) return null;
  const at = new Date(match[1]);
  if (!Number.isFinite(at.getTime())) return null;
  const requestUrl = match[3].split('?')[0];
  let routeKey = normalizedRoute(requestUrl);
  if (!routeKey && /\.(js|css|png|jpg|jpeg|gif|svg|ico|woff2?|map)$/i.test(requestUrl)) routeKey = '__static__';
  if (!routeKey) return null;
  const durationMs = Math.max(Number(match[5]) * 1000, 0);
  const durationBuckets = emptyDurationBuckets();
  durationBuckets[durationBucketKey(durationMs)] = 1;
  const status = Number(match[4]);
  return {
    at, routeKey, requestKind: requestUrl.startsWith('/api/') ? 'api' : (routeKey === '__static__' ? 'static' : 'page'),
    status, durationBuckets, bytesSent: Number(match[6]) || 0,
  };
}

function fileIdentity(filePath, stat) {
  return `${path.resolve(filePath)}:${Number(stat.dev || 0)}:${Number(stat.ino || 0)}:${Number(stat.birthtimeMs || 0)}`;
}

function addRow(map, parsed) {
  const bucket = new Date(parsed.at);
  bucket.setUTCSeconds(0, 0);
  const key = bucket.toISOString() + ':' + parsed.routeKey;
  let row = map.get(key);
  if (!row) {
    row = { layer: 'nginx', bucketStart: bucket, routeKey: parsed.routeKey, requestKind: parsed.requestKind,
      requestCount: 0, status2xx: 0, status3xx: 0, status4xx: 0, status429: 0, status5xx: 0,
      durationBuckets: emptyDurationBuckets(), bytesSent: 0, errorCount: 0,
      sampleType: 'access_log', coverageStatus: 'complete' };
    map.set(key, row);
  }
  row.requestCount++;
  if (parsed.status >= 200 && parsed.status < 300) row.status2xx++;
  else if (parsed.status >= 300 && parsed.status < 400) row.status3xx++;
  else if (parsed.status === 429) { row.status4xx++; row.status429++; }
  else if (parsed.status >= 400 && parsed.status < 500) row.status4xx++;
  else if (parsed.status >= 500) { row.status5xx++; row.errorCount++; }
  Object.keys(row.durationBuckets).forEach(key => { row.durationBuckets[key] += parsed.durationBuckets[key]; });
  row.bytesSent += parsed.bytesSent;
}

function extractCompleteLines(text) {
  const value = String(text || '');
  const lastBreak = value.lastIndexOf('\n');
  if (lastBreak < 0) return { lineMatches: [], selectedText: '' };
  const complete = value.slice(0, lastBreak + 1);
  const lineMatches = complete.match(/.*?(?:\r\n|\n)/g) || [];
  return { lineMatches, selectedText: lineMatches.slice(0, MAX_LINES).join('') };
}

// 覆盖缺口可见化（12.2）：把采集状态并入 cursor_payload，供健康页与排查直接看到未配置/不可读/首次尾部/轮转/解析失败；
// 写入失败只降级观测，不影响返回状态或业务。
async function recordStatus(patch) {
  try {
    await withTransaction(client => nginxCursorRepository.mergeCursorStatus(client, SCOPE_KEY, DATASET_CODE, patch));
  } catch (error) {
    console.warn('[site-analytics] Nginx 采集状态记录失败:', error.message);
  }
}

function statusPayload(status, extra) {
  return Object.assign({ status, statusAt: new Date().toISOString() }, extra || {});
}

async function collectNginxRuntime() {
  const filePath = String(process.env.NGINX_ACCESS_LOG_PATH || '').trim();
  if (!filePath) return { status: 'not_configured', processed: 0 };
  let stat;
  try { stat = fs.statSync(filePath); } catch (error) {
    console.warn('[site-analytics] Nginx 日志不可用:', error.message);
    await recordStatus(statusPayload('unavailable', { statusError: String(error.message || '').slice(0, 160) }));
    return { status: 'unavailable', processed: 0, error: error.message };
  }
  const identity = fileIdentity(filePath, stat);
  const cursorResult = await nginxCursorRepository.loadCursor(SCOPE_KEY, DATASET_CODE);
  const previous = cursorResult.rows[0] && cursorResult.rows[0].cursor_payload || {};
  let offset = Number(previous.offset) || 0;
  let generation = Number(previous.generation) || 0;
  // 覆盖缺口：轮转/截断造成的旧文件尾部缺失不可追回，必须持续标出；部分解析失败保留到下一次干净读取。
  let gapKind = ['rotated', 'truncated', 'partial'].includes(previous.gapKind) ? previous.gapKind : '';
  let gapAt = gapKind ? String(previous.gapAt || '') : '';
  let gapDetail = gapKind ? String(previous.gapDetail || '') : '';
  let cursorWarning = '';
  const gapStatus = () => (gapKind === 'rotated' || gapKind === 'truncated' ? 'rotated_gap' : (gapKind === 'partial' ? 'partial' : 'ok'));
  const gapPayload = () => (gapKind ? { gapKind, gapAt, gapDetail } : {});
  const setGap = (kind, detail) => { gapKind = kind; gapAt = new Date().toISOString(); gapDetail = detail; };
  if (!previous.fileIdentity) {
    await withTransaction(client => nginxCursorRepository.saveCursor(client, SCOPE_KEY, DATASET_CODE,
      statusPayload('initialized_at_tail', { fileIdentity: identity, offset: stat.size, generation })));
    return { status: 'initialized_at_tail', processed: 0, offset: stat.size };
  }
  if (previous.fileIdentity && previous.fileIdentity !== identity) {
    offset = 0; generation++;
    setGap('rotated', '日志文件已轮转，旧文件尾部未核对');
    cursorWarning = gapDetail;
  }
  if (stat.size < offset) {
    offset = 0; generation++;
    setGap('truncated', '日志文件被截断，已从新位置继续');
    cursorWarning = gapDetail;
  }
  if (stat.size === offset) {
    // 空轮询不得覆盖未消除的缺口状态，也不能把历史解析失败洗成正常。
    const status = gapStatus();
    const warning = [gapDetail, previous.lastParseFailures ? `上次有${previous.lastParseFailures}行日志无法解析` : ''].filter(Boolean).join('；');
    await withTransaction(client => nginxCursorRepository.saveCursor(client, SCOPE_KEY, DATASET_CODE,
      statusPayload(status, {
        fileIdentity: identity, offset, generation, lastReadAt: new Date().toISOString(),
        lastParseFailures: Number(previous.lastParseFailures) || 0, ...gapPayload(),
      }), warning));
    return { status, processed: 0, offset };
  }
  const readLength = Math.min(MAX_BYTES, stat.size - offset);
  const buffer = Buffer.alloc(readLength);
  let bytesRead = 0;
  try {
    const fd = fs.openSync(filePath, 'r');
    try { bytesRead = fs.readSync(fd, buffer, 0, readLength, offset); } finally { fs.closeSync(fd); }
  } catch (error) {
    // 文件属性可读但打开/读取失败（如 EACCES）也必须留痕，不能保持上一次的正常状态。
    console.warn('[site-analytics] Nginx 日志读取失败:', error.message);
    await recordStatus(statusPayload('unavailable', { statusError: String(error.message || '').slice(0, 160) }));
    return { status: 'unavailable', processed: 0, offset, error: error.message };
  }
  const text = buffer.subarray(0, bytesRead).toString('utf8');
  const extracted = extractCompleteLines(text);
  if (!extracted.lineMatches.length) {
    const status = gapKind ? gapStatus() : 'waiting_for_line';
    await withTransaction(client => nginxCursorRepository.saveCursor(client, SCOPE_KEY, DATASET_CODE,
      statusPayload(status, {
        fileIdentity: identity, offset, generation, lastReadAt: new Date().toISOString(),
        lastParseFailures: Number(previous.lastParseFailures) || 0, ...gapPayload(),
      }), gapDetail || cursorWarning || '日志尚未形成完整行'));
    return { status, processed: 0, offset };
  }
  const selectedText = extracted.selectedText;
  const selectedLines = selectedText.split(/\r?\n/).filter(Boolean);
  const consumed = Buffer.byteLength(selectedText, 'utf8');
  const endOffset = offset + consumed;
  const rows = new Map();
  let processed = 0;
  let parseFailures = 0;
  for (const line of selectedLines) {
    const parsed = parseNginxLine(line);
    if (parsed) { addRow(rows, parsed); processed++; }
    else parseFailures++;
  }
  if (parseFailures) {
    // 已有轮转/截断缺口时保留其类型（不可追回），否则登记为部分解析缺口。
    if (gapKind !== 'rotated' && gapKind !== 'truncated') setGap('partial', `有${parseFailures}行日志无法解析`);
    else gapDetail = [gapDetail, `本次有${parseFailures}行日志无法解析`].filter(Boolean).join('；');
  } else if (gapKind === 'partial' && processed > 0) {
    // 后续读到完整解析的新批次才算从部分解析缺口恢复。
    gapKind = ''; gapAt = ''; gapDetail = '';
  }
  const coveragePartial = parseFailures > 0 || gapKind === 'rotated' || gapKind === 'truncated';
  if (coveragePartial) rows.forEach(row => { row.coverageStatus = 'partial'; });
  const status = gapStatus();
  const payload = statusPayload(status, {
    fileIdentity: identity, offset: endOffset, generation, lastReadAt: new Date().toISOString(),
    lastParseFailures: parseFailures, ...gapPayload(),
  });
  const warning = [gapDetail, parseFailures && gapKind !== 'partial' ? `本次有${parseFailures}行日志无法解析` : ''].filter(Boolean).join('；');
  await withTransaction(async client => {
    await writeRuntimeRows([...rows.values()].map(row => ({ ...row,
      batchId: `nginx:${generation}:${offset}-${endOffset}:${row.bucketStart.toISOString()}:${row.routeKey}`,
      processInstance: 'nginx-collector', sourceFile: path.basename(filePath),
    })), client);
    await nginxCursorRepository.saveCursor(client, SCOPE_KEY, DATASET_CODE, payload, warning);
  });
  return { status, processed, rows: rows.size, offset: endOffset, parseFailures };
}

module.exports = { parseNginxLine, collectNginxRuntime, extractCompleteLines, statusPayload };

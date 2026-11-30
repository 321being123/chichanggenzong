'use strict';

// 数据层降级留痕与工单入库（方案 FIX-15）。
const MAX_EVENTS = 200;
const events = [];

function recordDegraded({ dataset = '', source = '', scope = '', error = null, note = '' } = {}) {
  const event = {
    dataset: String(dataset || ''),
    source: String(source || ''),
    scope: String(scope || ''),
    errorCode: error && error.code ? String(error.code) : 'UPSTREAM_FAILED',
    errorMessage: error && error.message ? String(error.message).slice(0, 200) : '',
    note: String(note || ''),
    at: new Date().toISOString(),
  };
  events.push(event);
  if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
  console.warn(`[数据层降级] ${event.dataset}/${event.source}${event.scope ? ' ' + event.scope : ''}：`
    + `${event.errorCode} ${event.errorMessage}`);
  return event;
}

function degradedResult({ dataset = '', source = '', scope = '', error = null, cachedData = null, note = '' } = {}) {
  const event = recordDegraded({ dataset, source, scope, error, note });
  return { ok: false, degraded: true, errorCode: event.errorCode, cachedData };
}

function listDegraded() {
  return events.slice();
}

function clearDegraded() {
  events.length = 0;
}

function summarizeDegraded() {
  const byKey = new Map();
  for (const event of events) {
    const key = `${event.dataset}|${event.source}|${event.errorCode}`;
    byKey.set(key, (byKey.get(key) || 0) + 1);
  }
  return [...byKey.entries()].map(([key, count]) => {
    const [dataset, source, errorCode] = key.split('|');
    return { dataset, source, errorCode, count };
  });
}

async function persistDegradedIssue(client, { dataset = '', source = '', scope = '', error = null, note = '' } = {}) {
  const qualityIssueScopeRepository = require('../repositories/qualityIssueScopeRepository');
  const errorCode = error && error.code ? String(error.code) : 'UPSTREAM_FAILED';
  const subjectScopeKey = `${dataset || 'unknown'}|${source || 'unknown'}|${scope || 'all'}`;
  return qualityIssueScopeRepository.upsertScopedQualityIssue(client, {
    scopeKind: 'dataset_degraded',
    subjectScopeKey,
    datasetCode: dataset || 'unknown',
    fieldCode: source || '',
    issueType: `degraded_${errorCode.toLowerCase()}`,
    severity: 'warning',
    sourceCode: source || null,
    details: {
      subject_scope_key: subjectScopeKey,
      dataset,
      source,
      scope,
      errorCode,
      errorMessage: error && error.message ? String(error.message).slice(0, 200) : '',
      note,
    },
  });
}

module.exports = { recordDegraded, degradedResult, listDegraded, clearDegraded, summarizeDegraded, persistDegradedIssue };

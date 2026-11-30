'use strict';

const ABORT_CODES = new Set([
  'JOB_BUDGET_EXCEEDED',
  'POLICY_NOT_CONFIGURED',
  'DATASET_LOCKED',
  'CANCELLED',
  'INVALID_CREDENTIAL',
  'DEADLINE_EXCEEDED',
  'CIRCUIT_OPEN',
  'RATE_LIMIT',
  'RATE_LIMITED',
  'QUOTA_EXHAUSTED',
  'PERMISSION_DENIED',
  'ENDPOINT_DISABLED',
  'NOT_CONFIGURED',
]);

class AdapterError extends Error {
  constructor(message, code, options = {}) {
    super(message, options);
    this.name = 'AdapterError';
    this.code = code;
  }
}

class TushareRequestError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'TushareRequestError';
    this.code = code;
    this.errorType = details.errorType || (code === 'RATE_LIMIT' || code === 'QUOTA_EXHAUSTED' ? 'rate_limit' : 'network');
    this.statusCode = details.statusCode || null;
    this.apiName = details.apiName || '';
    this.source = details.source || 'tushare';
    this.tokenFingerprint = details.tokenFingerprint || '';
    this.upstreamCode = details.upstreamCode == null ? null : details.upstreamCode;
    this.retryable = !['RATE_LIMIT', 'QUOTA_EXHAUSTED', 'AUTH_ERROR', 'PERMISSION_DENIED', 'INVALID_PARAMETER'].includes(code);
  }
}

function isAdapterAbort(error) {
  return Boolean(error && ABORT_CODES.has(error.code));
}

module.exports = { AdapterError, ABORT_CODES, TushareRequestError, isAdapterAbort };

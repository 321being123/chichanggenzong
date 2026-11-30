'use strict';

const { pool } = require('../db/connection');

async function upsertScopedQualityIssue(client, {
  scopeKind = 'dataset_degraded',
  subjectScopeKey,
  datasetCode,
  fieldCode = '',
  issueType,
  severity = 'warning',
  sourceCode = null,
  details = {},
}) {
  const runner = client || pool;
  const { rows } = await runner.query(`
    INSERT INTO ops.quality_issue_scope (
      scope_kind, subject_scope_key, dataset_code, field_code, issue_type,
      status, severity, source_code, details, first_seen_at, last_seen_at
    )
    VALUES ($1, $2, $3, $4, $5, 'open', $6, $7, $8::jsonb, now(), now())
    ON CONFLICT (scope_kind, subject_scope_key, dataset_code, field_code, issue_type)
      WHERE status = 'open'
    DO UPDATE SET
      severity = EXCLUDED.severity,
      source_code = COALESCE(EXCLUDED.source_code, ops.quality_issue_scope.source_code),
      details = EXCLUDED.details,
      last_seen_at = now()
    RETURNING issue_id, status
  `, [
    String(scopeKind || 'dataset_degraded'),
    String(subjectScopeKey || 'all'),
    String(datasetCode || 'unknown'),
    String(fieldCode || ''),
    String(issueType || 'degraded_unknown'),
    String(severity || 'warning'),
    sourceCode ? String(sourceCode) : null,
    JSON.stringify(details || {}),
  ]);
  return rows[0] || null;
}

module.exports = { upsertScopedQualityIssue };

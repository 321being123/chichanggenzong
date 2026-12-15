const { pool } = require('../db/connection');

// 网站统计 2.0 增量汇总仓储层：仅承载参数化 SQL 与事务控制，口径计算在 siteAnalyticsRollup / domain/analyticsV2。

async function readRollupState(metricVersion = 2, client = pool) {
  await client.query(
    `INSERT INTO ops.site_analytics_rollup_state (metric_version)
     VALUES ($1::int)
     ON CONFLICT (metric_version) DO NOTHING`,
    [metricVersion]
  );
  const { rows } = await client.query(
    `SELECT metric_version, published_received_at, published_event_id,
            cursor_received_at, cursor_event_id, pending_recompute_keys,
            last_run_at, last_success_at, last_error, updated_at
       FROM ops.site_analytics_rollup_state
      WHERE metric_version = $1::int
      LIMIT 1`,
    [metricVersion]
  );
  return rows[0] || null;
}

async function markRollupRunStart(metricVersion = 2) {
  await pool.query(
    `INSERT INTO ops.site_analytics_rollup_state (metric_version, last_run_at, updated_at)
     VALUES ($1::int, now(), now())
     ON CONFLICT (metric_version) DO UPDATE SET
       last_run_at = now(),
       updated_at = now()`,
    [metricVersion]
  );
}

async function markRollupError(metricVersion = 2, errorMessage = '') {
  await pool.query(
    `UPDATE ops.site_analytics_rollup_state
        SET last_error = $2::text, updated_at = now()
      WHERE metric_version = $1::int`,
    [metricVersion, String(errorMessage || '').slice(0, 500)]
  );
}

async function readEventsBatch({ afterReceivedAt = null, afterEventId = '', limit = 1000 } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 500, 1), 5000);
  const { rows } = await pool.query(
    `SELECT event_id, received_at, occurred_at, started_at, ended_at, duration_ms, segment_seq,
            event_name, page_key, feature_key, action_key, result_status, failure_category,
            flow_ref_hash, target_type, target_ref_hash, session_key, visitor_key,
            user_key, subject_key_version, (user_key IS NOT NULL) AS is_authenticated, env_class, actor_class,
            classification_reason, properties, cohort_membership_at_event, cohort_learner_at_event
       FROM ops.site_events
      WHERE ($1::timestamptz IS NULL OR (received_at, event_id) > ($1::timestamptz, $2::text))
      ORDER BY received_at ASC, event_id ASC
      LIMIT $3::int`,
    [afterReceivedAt || null, String(afterEventId || ''), safeLimit]
  );
  return rows;
}

async function readEventsForUserSubjectWindow({ subjectKeyVersion, userKey, windowStart, windowEnd }) {
  const { rows } = await pool.query(
    `SELECT event_id, received_at, occurred_at, started_at, ended_at, duration_ms, segment_seq,
            event_name, page_key, feature_key, action_key, result_status, failure_category,
            flow_ref_hash, target_type, target_ref_hash, session_key, visitor_key,
            user_key, subject_key_version, (user_key IS NOT NULL) AS is_authenticated, env_class, actor_class,
            classification_reason, properties, cohort_membership_at_event, cohort_learner_at_event
       FROM ops.site_events
      WHERE subject_key_version = $1::int
        AND user_key = $2::text
        AND env_class = 'prod'
        AND (
          (occurred_at >= $3::timestamptz AND occurred_at < $4::timestamptz)
          OR (ended_at IS NOT NULL AND started_at IS NOT NULL AND ended_at > $3::timestamptz AND started_at < $4::timestamptz)
        )
      ORDER BY occurred_at ASC, received_at ASC, event_id ASC`,
    [Number(subjectKeyVersion), String(userKey), windowStart, windowEnd]
  );
  return rows;
}

async function readEventsForVisitorSubjectWindow({ visitorKey, windowStart, windowEnd }) {
  const { rows } = await pool.query(
    `SELECT event_id, received_at, occurred_at, started_at, ended_at, duration_ms, segment_seq,
            event_name, page_key, feature_key, action_key, result_status, failure_category,
            flow_ref_hash, target_type, target_ref_hash, session_key, visitor_key,
            user_key, subject_key_version, (user_key IS NOT NULL) AS is_authenticated, env_class, actor_class,
            classification_reason, properties, cohort_membership_at_event, cohort_learner_at_event
       FROM ops.site_events
      WHERE user_key IS NULL
        AND visitor_key = $1::text
        AND env_class = 'prod'
        AND (
          (occurred_at >= $2::timestamptz AND occurred_at < $3::timestamptz)
          OR (ended_at IS NOT NULL AND started_at IS NOT NULL AND ended_at > $2::timestamptz AND started_at < $3::timestamptz)
        )
      ORDER BY occurred_at ASC, received_at ASC, event_id ASC`,
    [String(visitorKey), windowStart, windowEnd]
  );
  return rows;
}

async function readOverridesForSubject(subjectKeyVersion, userKey) {
  const { rows } = await pool.query(
    `SELECT override_id, subject_key_version, user_key, valid_from, valid_to, actor_class, reason
       FROM ops.site_analytics_internal_overrides
      WHERE subject_key_version = $1::int
        AND user_key = $2::text
      ORDER BY valid_from DESC, override_id DESC`,
    [Number(subjectKeyVersion), String(userKey)]
  );
  return rows;
}

async function readAffectedDatesForSubject(subjectKeyVersion, userKey) {
  const { rows } = await pool.query(
    `SELECT DISTINCT timezone('Asia/Shanghai', occurred_at)::date::text AS biz_date
       FROM ops.site_events
      WHERE subject_key_version = $1::int
        AND user_key = $2::text
        AND env_class = 'prod'
     UNION
     SELECT DISTINCT biz_date::text AS biz_date
       FROM ops.site_user_feature_daily
      WHERE subject_key_version = $1::int
        AND user_key = $2::text`,
    [Number(subjectKeyVersion), String(userKey)]
  );
  return rows.map((r) => String(r.biz_date).slice(0, 10)).filter(Boolean);
}

async function isSubjectDeleted(client, subjectKeyVersion, userKey) {
  if (Number(subjectKeyVersion) <= 0) return false;
  const { rows } = await client.query(
    `SELECT 1 FROM ops.site_analytics_deleted_subjects
      WHERE subject_key_version = $1::int AND user_key = $2::text
      LIMIT 1`,
    [Number(subjectKeyVersion), String(userKey)]
  );
  return rows.length > 0;
}

async function purgeDeletedSubjectInTx(client, subjectKeyVersion, userKey) {
  await client.query(
    `DELETE FROM ops.site_user_feature_daily
      WHERE subject_key_version = $1::int AND user_key = $2::text`,
    [Number(subjectKeyVersion), String(userKey)]
  );
  await client.query(
    `DELETE FROM ops.site_events
      WHERE subject_key_version = $1::int AND user_key = $2::text`,
    [Number(subjectKeyVersion), String(userKey)]
  );
}

async function replaceSubjectDayRows(client, { bizDate, subjectKeyVersion, userKey, metricVersion = 2, rows = [] }) {
  await client.query(
    `SELECT pg_advisory_xact_lock(hashtext($1::text))`,
    [`site_analytics_subject:${Number(subjectKeyVersion)}:${String(userKey)}`]
  );
  if (await isSubjectDeleted(client, subjectKeyVersion, userKey)) {
    await purgeDeletedSubjectInTx(client, subjectKeyVersion, userKey);
    return { deleted: true, written: 0 };
  }
  await client.query(
    `DELETE FROM ops.site_user_feature_daily
      WHERE biz_date = $1::date
        AND subject_key_version = $2::int
        AND user_key = $3::text
        AND metric_version = $4::int`,
    [bizDate, Number(subjectKeyVersion), String(userKey), Number(metricVersion)]
  );

  let written = 0;
  for (const row of rows) {
    await client.query(
      `INSERT INTO ops.site_user_feature_daily (
         biz_date, subject_key_version, user_key, feature_key, traffic_scope, metric_version,
         event_count, action_count, visit_starts, page_view_count, effective_ms,
         is_visited, is_effective_active, is_key_completed, success_count, failure_count,
         first_event_at, last_event_at, first_feature_use_at,
         membership_at_day, learner_at_day, coverage_status, computed_at, watermark_received_at
       ) VALUES (
         $1::date, $2::int, $3::text, $4::text, $5::text, $6::int,
         $7::int, $8::int, $9::int, $10::int, $11::bigint,
         $12::boolean, $13::boolean, $14::boolean, $15::int, $16::int,
         $17::timestamptz, $18::timestamptz, $19::timestamptz,
         $20::text, $21::text, $22::text, now(), $23::timestamptz
       )`,
      [
        bizDate,
        Number(subjectKeyVersion),
        String(userKey),
        String(row.featureKey),
        String(row.trafficScope),
        Number(metricVersion),
        Number(row.eventCount || 0),
        Number(row.actionCount || 0),
        Number(row.visitStarts || 0),
        Number(row.pageViewCount || 0),
        Math.max(0, Math.round(Number(row.effectiveMs || 0))),
        Boolean(row.isVisited),
        Boolean(row.isEffectiveActive),
        Boolean(row.isKeyCompleted),
        Number(row.successCount || 0),
        Number(row.failureCount || 0),
        row.firstEventAt || null,
        row.lastEventAt || null,
        row.firstFeatureUseAt || null,
        String(row.membershipAtDay || 'unknown'),
        String(row.learnerAtDay || 'unknown'),
        String(row.coverageStatus || 'complete'),
        row.watermarkReceivedAt || null,
      ]
    );
    written += 1;
  }
  return { deleted: false, written };
}

async function upsertDailyCoverage(client, { bizDate, metricVersion = 2, earliestReceivedAt, latestReceivedAt }) {
  await client.query(
    `INSERT INTO ops.site_analytics_daily_coverage (
       biz_date, metric_version, coverage_status, reason, earliest_received_at, latest_received_at, updated_at
     ) VALUES (
       $1::date, $2::int, 'complete', '增量汇总已覆盖当日已接收事件', $3::timestamptz, $4::timestamptz, now()
     )
     ON CONFLICT (biz_date, metric_version) DO UPDATE SET
       coverage_status = CASE
         WHEN ops.site_analytics_daily_coverage.coverage_status IN ('gap','purged') THEN ops.site_analytics_daily_coverage.coverage_status
         ELSE 'complete'
       END,
       reason = CASE
         WHEN ops.site_analytics_daily_coverage.coverage_status IN ('gap','purged') THEN ops.site_analytics_daily_coverage.reason
         ELSE '增量汇总已覆盖当日已接收事件'
       END,
       earliest_received_at = LEAST(ops.site_analytics_daily_coverage.earliest_received_at, EXCLUDED.earliest_received_at),
       latest_received_at = GREATEST(ops.site_analytics_daily_coverage.latest_received_at, EXCLUDED.latest_received_at),
       updated_at = now()`,
    [bizDate, Number(metricVersion), earliestReceivedAt || null, latestReceivedAt || null]
  );
}

async function updateRollupSuccessState(client, {
  metricVersion = 2,
  cursorReceivedAt,
  cursorEventId,
  publishedReceivedAt,
  publishedEventId,
  pendingRecomputeKeys = [],
}) {
  await client.query(
    `UPDATE ops.site_analytics_rollup_state
        SET cursor_received_at = COALESCE($2::timestamptz, cursor_received_at),
            cursor_event_id = CASE WHEN $2::timestamptz IS NULL THEN cursor_event_id ELSE $3::text END,
            published_received_at = COALESCE($4::timestamptz, published_received_at),
            published_event_id = CASE WHEN $4::timestamptz IS NULL THEN published_event_id ELSE $5::text END,
            pending_recompute_keys = $6::jsonb,
            last_success_at = now(),
            last_error = '',
            updated_at = now()
      WHERE metric_version = $1::int`,
    [
      Number(metricVersion),
      cursorReceivedAt || null,
      String(cursorEventId || ''),
      publishedReceivedAt || null,
      String(publishedEventId || ''),
      JSON.stringify(pendingRecomputeKeys || []),
    ]
  );
}

async function commitRollupTransaction({ prepared = [], coverageList = [], successState = null, metricVersion = 2 }) {
  const client = await pool.connect();
  let writtenRows = 0;
  try {
    await client.query('BEGIN');
    for (const item of prepared) {
      const res = await replaceSubjectDayRows(client, {
        bizDate: item.bizDate,
        subjectKeyVersion: item.subject.subjectKeyVersion,
        userKey: item.subject.userKey,
        metricVersion,
        rows: item.rows,
      });
      writtenRows += res.written;
    }
    for (const cov of coverageList) {
      await upsertDailyCoverage(client, {
        bizDate: cov.bizDate,
        metricVersion,
        earliestReceivedAt: cov.earliestReceivedAt,
        latestReceivedAt: cov.latestReceivedAt,
      });
    }
    if (successState) {
      await updateRollupSuccessState(client, {
        metricVersion,
        ...successState,
      });
    }
    await client.query('COMMIT');
    return { writtenRows };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  readRollupState,
  markRollupRunStart,
  markRollupError,
  readEventsBatch,
  readEventsForUserSubjectWindow,
  readEventsForVisitorSubjectWindow,
  readOverridesForSubject,
  readAffectedDatesForSubject,
  isSubjectDeleted,
  replaceSubjectDayRows,
  upsertDailyCoverage,
  updateRollupSuccessState,
  commitRollupTransaction,
};

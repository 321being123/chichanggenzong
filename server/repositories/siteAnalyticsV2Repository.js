const { pool } = require('../db/connection');

// 网站运营分析 2.0 查询仓储层：仅承载参数化 SQL，口径与权限边界由 domain / service 控制。

async function readRollupStatus(metricVersion = 2) {
  const { rows } = await pool.query(
    `SELECT metric_version, published_received_at, published_event_id,
            cursor_received_at, cursor_event_id, last_run_at, last_success_at, last_error
       FROM ops.site_analytics_rollup_state
      WHERE metric_version = $1::int
      LIMIT 1`,
    [Number(metricVersion)]
  );
  return rows[0] || null;
}

async function readCoverageDays(fromDate, toDate, metricVersion = 2) {
  const { rows } = await pool.query(
    `SELECT biz_date::text AS biz_date, coverage_status, reason, earliest_received_at, latest_received_at, purged_at
       FROM ops.site_analytics_daily_coverage
      WHERE metric_version = $1::int
        AND biz_date >= $2::date
        AND biz_date <= $3::date
      ORDER BY biz_date ASC`,
    [Number(metricVersion), fromDate, toDate]
  );
  return rows;
}

async function readCoverageBounds(metricVersion = 2) {
  const { rows } = await pool.query(
    `SELECT MIN(biz_date)::text AS earliest_date,
            MAX(biz_date)::text AS latest_date
       FROM ops.site_analytics_daily_coverage
      WHERE metric_version = $1::int`,
    [Number(metricVersion)]
  );
  return rows[0] || { earliest_date: null, latest_date: null };
}

async function readUserDailyFeatureRows({ fromDate, toDate, trafficScope, featureKey = '__all__', metricVersion = 2 }) {
  const { rows } = await pool.query(
    `SELECT biz_date::text AS biz_date,
            subject_key_version,
            user_key,
            feature_key,
            event_count,
            action_count,
            visit_starts,
            page_view_count,
            effective_ms,
            is_visited,
            is_effective_active,
            is_key_completed,
            success_count,
            failure_count,
            first_event_at,
            last_event_at,
            first_feature_use_at,
            membership_at_day,
            learner_at_day
       FROM ops.site_user_feature_daily
      WHERE metric_version = $1::int
        AND traffic_scope = $2::text
        AND feature_key = $3::text
        AND biz_date >= $4::date
        AND biz_date <= $5::date`,
    [Number(metricVersion), String(trafficScope), String(featureKey), fromDate, toDate]
  );
  return rows;
}

async function readAllFeatureDailyRows({ fromDate, toDate, trafficScope, featureKey = null, metricVersion = 2 }) {
  const { rows } = await pool.query(
    `SELECT biz_date::text AS biz_date,
            subject_key_version,
            user_key,
            feature_key,
            event_count,
            action_count,
            visit_starts,
            page_view_count,
            effective_ms,
            is_visited,
            is_effective_active,
            is_key_completed,
            success_count,
            failure_count,
            first_event_at,
            last_event_at,
            membership_at_day,
            learner_at_day
       FROM ops.site_user_feature_daily
      WHERE metric_version = $1::int
        AND traffic_scope = $2::text
        AND feature_key <> '__all__'
        AND ($3::text IS NULL OR feature_key = $3::text)
        AND biz_date >= $4::date
        AND biz_date <= $5::date`,
    [Number(metricVersion), String(trafficScope), featureKey || null, fromDate, toDate]
  );
  return rows;
}

async function readHourlyDistribution({ startAt, endAt, includeInternal = false }) {
  const { rows } = await pool.query(
    `SELECT EXTRACT(HOUR FROM timezone('Asia/Shanghai', occurred_at))::int AS hour,
            COUNT(*) FILTER (WHERE event_name = 'page_view')::int AS page_views,
            COUNT(DISTINCT user_key) FILTER (WHERE user_key IS NOT NULL AND subject_key_version >= 1)::int AS registered_users,
            COUNT(DISTINCT visitor_key) FILTER (WHERE visitor_key IS NOT NULL)::int AS visitors
       FROM ops.site_events
      WHERE env_class = 'prod'
        AND ($3::boolean = true OR actor_class NOT IN ('internal_staff', 'internal_list'))
        AND occurred_at >= $1::timestamptz
        AND occurred_at < $2::timestamptz
      GROUP BY 1
      ORDER BY 1 ASC`,
    [startAt, endAt, Boolean(includeInternal)]
  );
  return rows;
}

async function readRecent5mVisitors({ asOf, includeInternal = false }) {
  const { rows } = await pool.query(
    `SELECT COUNT(DISTINCT visitor_key) FILTER (WHERE visitor_key IS NOT NULL)::int AS recent_visitors,
            COUNT(DISTINCT user_key) FILTER (WHERE user_key IS NOT NULL AND subject_key_version >= 1)::int AS recent_registered_users,
            MAX(received_at) AS latest_received_at
       FROM ops.site_events
      WHERE env_class = 'prod'
        AND ($2::boolean = true OR actor_class NOT IN ('internal_staff', 'internal_list'))
        AND occurred_at >= ($1::timestamptz - interval '5 minutes')
        AND occurred_at <= $1::timestamptz
        AND event_name <> 'telemetry_init'`,
    [asOf, Boolean(includeInternal)]
  );
  return rows[0] || { recent_visitors: 0, recent_registered_users: 0, latest_received_at: null };
}

async function readNewRegistrations({ startAt, endAt }) {
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS total
       FROM public.users
      WHERE status <> 'deleted'
        AND created_at >= $1::timestamptz
        AND created_at < $2::timestamptz`,
    [startAt, endAt]
  );
  return Number(rows[0] && rows[0].total || 0);
}

async function readNewRegisteredUsersInWindow({ startAt, endAt }) {
  const { rows } = await pool.query(
    `SELECT subject_id::text AS subject_identity, created_at
       FROM public.users
      WHERE status <> 'deleted'
        AND created_at >= $1::timestamptz
        AND created_at < $2::timestamptz`,
    [startAt, endAt]
  );
  return rows;
}

async function readTopActions({ startAt, endAt, includeInternal = false, featureKey = null, limit = 15 }) {
  const { rows } = await pool.query(
    `SELECT COALESCE(NULLIF(action_key, ''), event_name) AS action_code,
            feature_key,
            COUNT(*)::int AS total_count,
            COUNT(DISTINCT COALESCE(user_key, visitor_key))::int AS unique_subjects,
            COUNT(*) FILTER (WHERE result_status = 'success')::int AS success_count,
            COUNT(*) FILTER (WHERE result_status = 'failure')::int AS failure_count
       FROM ops.site_events
      WHERE env_class = 'prod'
        AND ($3::boolean = true OR actor_class NOT IN ('internal_staff', 'internal_list'))
        AND occurred_at >= $1::timestamptz
        AND occurred_at < $2::timestamptz
        AND ($4::text IS NULL OR feature_key = $4::text)
        AND event_name NOT IN ('telemetry_init', 'engagement')
      GROUP BY 1, 2
      ORDER BY unique_subjects DESC, total_count DESC
      LIMIT $5::int`,
    [startAt, endAt, Boolean(includeInternal), featureKey || null, Math.min(Math.max(Number(limit) || 15, 1), 100)]
  );
  return rows;
}

async function readTopFailures({ startAt, endAt, includeInternal = false, limit = 5 }) {
  const { rows } = await pool.query(
    `SELECT feature_key,
            COALESCE(NULLIF(action_key, ''), event_name) AS action_code,
            COUNT(*)::int AS failure_count,
            COUNT(DISTINCT COALESCE(user_key, visitor_key))::int AS affected_users
       FROM ops.site_events
      WHERE env_class = 'prod'
        AND ($3::boolean = true OR actor_class NOT IN ('internal_staff', 'internal_list'))
        AND occurred_at >= $1::timestamptz
        AND occurred_at < $2::timestamptz
        AND (result_status = 'failure' OR (event_name = 'import_result' AND properties->>'result' = 'failure'))
      GROUP BY 1, 2
      ORDER BY affected_users DESC, failure_count DESC
      LIMIT $4::int`,
    [startAt, endAt, Boolean(includeInternal), Math.min(Math.max(Number(limit) || 5, 1), 20)]
  );
  return rows;
}

async function readOrderedEventsForWindow({ startAt, endAt, includeInternal = false, limit = 20000 }) {
  const { rows } = await pool.query(
    `SELECT event_id, occurred_at, received_at, started_at, ended_at, duration_ms,
            event_name, page_key, feature_key, action_key, result_status, failure_category,
            flow_ref_hash, target_type, target_ref_hash, session_key,
            visitor_key, user_key, subject_key_version, (user_key IS NOT NULL) AS is_authenticated, actor_class,
            module, entry, properties
       FROM ops.site_events
      WHERE env_class = 'prod'
        AND ($3::boolean = true OR actor_class NOT IN ('internal_staff', 'internal_list'))
        AND occurred_at >= $1::timestamptz
        AND occurred_at < $2::timestamptz
      ORDER BY occurred_at ASC, received_at ASC, event_id ASC
      LIMIT $4::int`,
    [startAt, endAt, Boolean(includeInternal), Math.min(Math.max(Number(limit) || 20000, 1), 50000)]
  );
  return rows;
}

async function readRegisteredActiveHistory({ fromDate, toDate, horizonEndDate, trafficScope, metricVersion = 2 }) {
  const { rows } = await pool.query(
    `WITH first_active AS (
       SELECT subject_key_version,
              user_key,
              MIN(biz_date) AS first_active_date
         FROM ops.site_user_feature_daily
        WHERE metric_version = $1::int
          AND traffic_scope = $2::text
          AND feature_key = '__all__'
          AND subject_key_version >= 1
          AND is_effective_active = true
        GROUP BY subject_key_version, user_key
       HAVING MIN(biz_date) >= $3::date AND MIN(biz_date) <= $4::date
     )
     SELECT fa.subject_key_version,
            fa.user_key,
            fa.first_active_date::text AS first_active_date,
            d.biz_date::text AS active_date,
            d.membership_at_day,
            d.learner_at_day
       FROM first_active fa
       JOIN ops.site_user_feature_daily d
         ON d.subject_key_version = fa.subject_key_version
        AND d.user_key = fa.user_key
        AND d.metric_version = $1::int
        AND d.traffic_scope = $2::text
        AND d.feature_key = '__all__'
        AND d.is_effective_active = true
        AND d.biz_date >= fa.first_active_date
        AND d.biz_date <= $5::date
      ORDER BY fa.first_active_date ASC, d.biz_date ASC`,
    [Number(metricVersion), String(trafficScope), fromDate, toDate, horizonEndDate]
  );
  return rows;
}

async function readRegisteredUserDailyAllHorizon({ fromDate, toDate, trafficScope, metricVersion = 2 }) {
  const { rows } = await pool.query(
    `SELECT subject_key_version,
            user_key,
            biz_date::text AS biz_date,
            is_effective_active,
            effective_ms,
            membership_at_day,
            learner_at_day
       FROM ops.site_user_feature_daily
      WHERE metric_version = $1::int
        AND traffic_scope = $2::text
        AND feature_key = '__all__'
        AND subject_key_version >= 1
        AND biz_date >= $3::date
        AND biz_date <= $4::date
      ORDER BY biz_date ASC`,
    [Number(metricVersion), String(trafficScope), fromDate, toDate]
  );
  return rows;
}

async function readAuthorizedUsers({ includeMembership = false, includeLearner = false }) {
  const { rows } = await pool.query(
    `SELECT u.username,
            COALESCE(NULLIF(u.nickname, ''), u.username) AS display_name,
            u.subject_id::text AS subject_identity,
            u.status,
            u.created_at,
            u.last_login,
            COALESCE(u.analytics_opt_out, false) AS analytics_opt_out,
            CASE
              WHEN $1::boolean THEN EXISTS (
                SELECT 1
                  FROM public.auth_member_roles mr
                  JOIN public.auth_roles ar ON ar.code = mr.role_code AND ar.is_active = TRUE
                 WHERE mr.username = u.username
                   AND mr.subject_id = u.subject_id
                   AND mr.role_code = 'custom.paid_member'
                   AND (mr.expires_at IS NULL OR mr.expires_at > now())
              )
              ELSE NULL
            END AS is_member,
            CASE
              WHEN $2::boolean THEN EXISTS (
                SELECT 1
                  FROM public.course_enrollments ce
                 WHERE ce.subject_id = u.subject_id
                   AND ce.status = 'active'
                   AND (ce.expires_at IS NULL OR ce.expires_at > now())
              )
              ELSE NULL
            END AS is_learner
       FROM public.users u
      WHERE u.status <> 'deleted'
      ORDER BY u.created_at DESC`,
    [Boolean(includeMembership), Boolean(includeLearner)]
  );
  return rows;
}

async function isSubjectDeleted(subjectKeyVersion, userKey) {
  const { rows } = await pool.query(
    `SELECT 1 FROM ops.site_analytics_deleted_subjects
      WHERE subject_key_version = $1::int AND user_key = $2::text
      LIMIT 1`,
    [Number(subjectKeyVersion), String(userKey)]
  );
  return rows.length > 0;
}

async function readSubjectCalendarRows({ subjectKeyVersion, userKey, fromDate, toDate, trafficScope, metricVersion = 2 }) {
  const { rows } = await pool.query(
    `SELECT biz_date::text AS biz_date,
            event_count,
            action_count,
            visit_starts,
            effective_ms,
            is_visited,
            is_effective_active,
            is_key_completed,
            success_count,
            failure_count,
            first_event_at,
            last_event_at
       FROM ops.site_user_feature_daily
      WHERE subject_key_version = $1::int
        AND user_key = $2::text
        AND feature_key = '__all__'
        AND traffic_scope = $3::text
        AND metric_version = $4::int
        AND biz_date >= $5::date
        AND biz_date <= $6::date
      ORDER BY biz_date DESC`,
    [Number(subjectKeyVersion), String(userKey), String(trafficScope), Number(metricVersion), fromDate, toDate]
  );
  return rows;
}

async function readSubjectJourneyEvents({ subjectKeyVersion, userKey, startAt, endAt, includeInternal = false, limit = 500 }) {
  const { rows } = await pool.query(
    `SELECT event_id, occurred_at, received_at, started_at, ended_at, duration_ms, segment_seq,
            event_name, page_key, feature_key, action_key, result_status, failure_category,
            flow_ref_hash, target_type, target_ref_hash, session_key,
            visitor_key, user_key, subject_key_version, (user_key IS NOT NULL) AS is_authenticated, actor_class,
            device_type, module, entry, properties
       FROM ops.site_events
      WHERE subject_key_version = $1::int
        AND user_key = $2::text
        AND env_class = 'prod'
        AND ($3::boolean = true OR actor_class NOT IN ('internal_staff', 'internal_list'))
        AND occurred_at >= $4::timestamptz
        AND occurred_at < $5::timestamptz
      ORDER BY occurred_at ASC, received_at ASC, event_id ASC
      LIMIT $6::int`,
    [Number(subjectKeyVersion), String(userKey), Boolean(includeInternal), startAt, endAt, Math.min(Math.max(Number(limit) || 500, 1), 2000)]
  );
  return rows;
}

async function readUserByUsernameForOverride(username) {
  const { rows } = await pool.query(
    `SELECT username, subject_id::text AS subject_identity, status
       FROM public.users
      WHERE username = $1::text
      LIMIT 1`,
    [String(username)]
  );
  return rows[0] || null;
}

async function insertInternalOverride({ subjectKeyVersion, userKey, validFrom, validTo = null, actorClass, reason = '', operatorUsername = '' }) {
  const { rows } = await pool.query(
    `INSERT INTO ops.site_analytics_internal_overrides
       (subject_key_version, user_key, valid_from, valid_to, actor_class, reason, operator_username)
     VALUES ($1::int, $2::text, $3::timestamptz, $4::timestamptz, $5::text, $6::text, $7::text)
     RETURNING override_id, subject_key_version, user_key, valid_from, valid_to, actor_class, reason, created_at`,
    [
      Number(subjectKeyVersion),
      String(userKey),
      validFrom,
      validTo || null,
      String(actorClass),
      String(reason || '').slice(0, 300),
      String(operatorUsername || ''),
    ]
  );
  return rows[0] || null;
}

module.exports = {
  readRollupStatus,
  readCoverageDays,
  readCoverageBounds,
  readUserDailyFeatureRows,
  readAllFeatureDailyRows,
  readHourlyDistribution,
  readRecent5mVisitors,
  readNewRegistrations,
  readNewRegisteredUsersInWindow,
  readTopActions,
  readTopFailures,
  readOrderedEventsForWindow,
  readRegisteredActiveHistory,
  readRegisteredUserDailyAllHorizon,
  readAuthorizedUsers,
  isSubjectDeleted,
  readSubjectCalendarRows,
  readSubjectJourneyEvents,
  readUserByUsernameForOverride,
  insertInternalOverride,
};

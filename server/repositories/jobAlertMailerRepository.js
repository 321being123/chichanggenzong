const { pool } = require('../db/connection');

const txControl = require('./transactionControl');

// 自 server/services/jobAlertMailer.js 迁入的数据读写函数（只做标准事实读写，业务判定仍留在服务层）。

const DELIVERY_RETRY_MINUTES = [1, 5, 15];
const MAX_DELIVERY_ATTEMPTS = DELIVERY_RETRY_MINUTES.length + 1;
const MAX_RECOVERY_SUMMARY_ATTEMPTS = 3;

async function claimAlertDelivery(alertId) {
  const { rows } = await pool.query(
    `UPDATE ops.alert_notifications
        SET status='sending', send_attempts=send_attempts+1, next_send_at=NULL, sending_started_at=now(), updated_at=now()
      WHERE alert_id=$1
        AND status IN ('pending','send_failed','sent','suppressed')
        AND send_attempts < $2
        AND (next_send_at IS NULL OR next_send_at <= now())
      RETURNING *`, [alertId, MAX_DELIVERY_ATTEMPTS]
  );
  return rows[0] || null;
}

async function claimRecoverySummaryAlerts() {
  const client = await pool.connect();
  try {
    const { rows: lockRows } = await client.query(
      `SELECT pg_try_advisory_lock(hashtext('ops.alert_notifications.recovery_summary')) AS locked`
    );
    if (!lockRows[0] || !lockRows[0].locked) {
      client.release();
      return null;
    }
    await txControl.begin(client);
    const { rows: triggerRows } = await client.query(
      `SELECT alert_id
         FROM ops.alert_notifications
        WHERE status='send_failed'
          AND (send_attempts > 0 OR recovery_attempts > 0)
          AND recovery_attempts < $1
          AND (next_send_at IS NULL OR next_send_at <= now())
        ORDER BY alert_id ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED`, [MAX_RECOVERY_SUMMARY_ATTEMPTS]
    );
    if (!triggerRows.length) {
      await txControl.commit(client);
      return { client, ids: [] };
    }
    const { rows } = await client.query(
      `SELECT alert_id
         FROM ops.alert_notifications
        WHERE status IN ('pending','send_failed')
          AND recovery_attempts < $1
          AND (next_send_at IS NULL OR next_send_at <= now())
        ORDER BY alert_id ASC
        FOR UPDATE SKIP LOCKED`, [MAX_RECOVERY_SUMMARY_ATTEMPTS]
    );
    if (!rows.length) {
      await txControl.commit(client);
      return { client, ids: [] };
    }
    const ids = rows.map(row => row.alert_id);
    await client.query(
      `UPDATE ops.alert_notifications
          SET status='sending', recovery_attempts=recovery_attempts+1,
              next_send_at=NULL, sending_started_at=now(), updated_at=now()
        WHERE alert_id=ANY($1::bigint[])`, [ids]
    );
    await txControl.commit(client);
    return { client, ids };
  } catch (error) {
    await txControl.rollback(client).catch(() => {});
    await client.query(`SELECT pg_advisory_unlock(hashtext('ops.alert_notifications.recovery_summary'))`).catch(() => {});
    client.release();
    throw error;
  }
}

async function loadResolutionCandidates(where, params) {
  const { rows } = await pool.query(
    // last_seen_at_version：全精度文本版本（复验 RR-03 的版本守卫要精确比较，
    // Date 只有毫秒精度，回比会因微秒被截断而永远不相等）。
    `SELECT *, last_seen_at::text AS last_seen_at_version FROM ops.alert_notifications
       WHERE status NOT IN ('resolved','acknowledged')
         AND alert_type NOT IN ('recovery','worker_recovered','job_overdue_recovered','external_api_switch','external_api_interface_failover')
         AND (${where})`, params
  );
  return rows;
}

async function insert_ops_alert_notifications(params, client = pool) {
  return client.query(`INSERT INTO ops.alert_notifications(alert_key,alert_type,severity,job_code,slot_id,scope_type,scope_key,subject,summary,next_send_at,next_check_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now(),now())
     ON CONFLICT(alert_key) DO UPDATE SET
       summary=EXCLUDED.summary, subject=EXCLUDED.subject,
       alert_type=CASE
         WHEN EXCLUDED.severity='critical' AND ops.alert_notifications.severity<>'critical'
           THEN EXCLUDED.alert_type
         ELSE ops.alert_notifications.alert_type
       END,
       severity=CASE
         WHEN EXCLUDED.severity='critical' THEN 'critical'
         ELSE ops.alert_notifications.severity
       END,
       scope_type=COALESCE(EXCLUDED.scope_type,ops.alert_notifications.scope_type),
       scope_key=COALESCE(EXCLUDED.scope_key,ops.alert_notifications.scope_key), last_seen_at=now(),
       occurrence_count=ops.alert_notifications.occurrence_count+1,
       status=CASE
         WHEN EXCLUDED.severity='critical' AND ops.alert_notifications.severity<>'critical' THEN 'pending'
         WHEN ops.alert_notifications.status IN ('acknowledged','resolved') THEN 'pending'
         ELSE ops.alert_notifications.status
       END,
       resolved_at=CASE WHEN ops.alert_notifications.status IN ('acknowledged','resolved') THEN NULL ELSE ops.alert_notifications.resolved_at END,
       acknowledged_at=CASE WHEN ops.alert_notifications.status IN ('acknowledged','resolved') THEN NULL ELSE ops.alert_notifications.acknowledged_at END,
       send_attempts=CASE WHEN ops.alert_notifications.status IN ('acknowledged','resolved') THEN 0
         WHEN EXCLUDED.severity='critical' AND ops.alert_notifications.severity<>'critical' THEN 0
         ELSE ops.alert_notifications.send_attempts
       END,
       recovery_attempts=CASE WHEN ops.alert_notifications.status IN ('acknowledged','resolved') THEN 0 ELSE ops.alert_notifications.recovery_attempts END,
       last_send_error=CASE
         WHEN EXCLUDED.severity='critical' AND ops.alert_notifications.severity<>'critical' THEN NULL
         WHEN ops.alert_notifications.status IN ('acknowledged','resolved') THEN NULL
         ELSE ops.alert_notifications.last_send_error
       END,
       sending_started_at=CASE
         WHEN EXCLUDED.severity='critical' AND ops.alert_notifications.severity<>'critical' THEN NULL
         WHEN ops.alert_notifications.status IN ('acknowledged','resolved') THEN NULL
         ELSE ops.alert_notifications.sending_started_at
       END,
       last_sent_at=CASE WHEN ops.alert_notifications.status IN ('acknowledged','resolved') THEN NULL ELSE ops.alert_notifications.last_sent_at END,
       next_send_at=CASE
         WHEN EXCLUDED.severity='critical' AND ops.alert_notifications.severity<>'critical' THEN now()
         WHEN ops.alert_notifications.status IN ('acknowledged','resolved') THEN now()
         ELSE ops.alert_notifications.next_send_at
       END,
       next_check_at=now(),
       updated_at=now()
     RETURNING *`, params);
}

async function update_ops_alert_notifications(params, client = pool) {
  return client.query(`UPDATE ops.alert_notifications
          SET status='suppressed', send_attempts=0, recovery_attempts=0,
              next_send_at=NULL, last_send_error=NULL, sending_started_at=NULL, updated_at=now()
        WHERE alert_id=$1`, params);
}

async function update_ops_alert_notifications_1(params, client = pool) {
  return client.query(`UPDATE ops.alert_notifications
          SET status='send_failed', last_send_error=$2,
              recovery_attempts=0,
              next_send_at=CASE WHEN send_attempts < $3 THEN now()+($4 || ' minutes')::interval ELSE NULL END,
              sending_started_at=NULL,
              updated_at=now()
        WHERE alert_id=$1 AND status='sending'`, params);
}

async function update_ops_alert_notifications_2(params, client = pool) {
  return client.query(`UPDATE ops.alert_notifications
          SET status='sent', send_attempts=0, recovery_attempts=0, last_sent_at=now(),
              next_send_at=now()+interval '6 hours', last_send_error=NULL,
              sending_started_at=NULL, updated_at=now()
        WHERE alert_id=$1 AND status='sending'`, params);
}

async function update_ops_alert_notifications_3(params, client = pool) {
  return client.query(`UPDATE ops.alert_notifications
          SET status='pending',next_send_at=NULL,next_check_at=now(),sending_started_at=NULL,updated_at=now()
        WHERE alert_id=$1 AND status <> 'sending'`, params);
}

async function update_ops_alert_notifications_4(params, client = pool) {
  return client.query(`UPDATE ops.alert_notifications
          SET status='pending', send_attempts=0, next_send_at=now(), last_send_error=NULL,
              recovery_attempts=0, sending_started_at=NULL, updated_at=now()
        WHERE alert_id=$1 AND status <> 'sending'
        RETURNING *`, params);
}

async function update_ops_alert_notifications_5(params, client = pool) {
  return client.query(`UPDATE ops.alert_notifications
          SET status='pending', next_send_at=now()+interval '1 minute', sending_started_at=NULL, updated_at=now()
        WHERE alert_id=$1 AND status <> 'sending'`, params);
}

async function update_ops_alert_notifications_6(params, client = pool) {
  return client.query(`UPDATE ops.alert_notifications SET status='suppressed', next_send_at=now()+interval '6 hours', sending_started_at=NULL, updated_at=now() WHERE alert_id=$1 AND status <> 'sending'`, params);
}

async function update_ops_alert_notifications_7(params, client = pool) {
  return client.query(`UPDATE ops.alert_notifications
        SET status=CASE WHEN recovery_attempts > 0 OR send_attempts >= $1 THEN 'send_failed' ELSE 'pending' END,
            next_send_at=now(), sending_started_at=NULL, updated_at=now()
      WHERE status='sending'
        AND COALESCE(sending_started_at, updated_at) < now()-interval '2 minutes'`, params);
}

async function select_ops_alert_notifications(params, client = pool) {
  return client.query(`SELECT * FROM ops.alert_notifications
      WHERE status IN ('pending','send_failed')
        AND send_attempts < $1
        AND recovery_attempts=0
        AND next_send_at IS NOT NULL AND next_send_at <= now()
      ORDER BY next_send_at ASC, alert_id ASC LIMIT $2`, params);
}

async function select_data(params, client = pool) {
  return client.query(`SELECT pg_advisory_unlock(hashtext('ops.alert_notifications.recovery_summary'))`);
}

async function select_ops_alert_notifications_1(params, client = pool) {
  return client.query(`SELECT alert_id
       FROM ops.alert_notifications
      WHERE status='send_failed'
        AND (send_attempts > 0 OR recovery_attempts > 0)
        AND recovery_attempts < $1
        AND (next_send_at IS NULL OR next_send_at <= now())
      LIMIT 1`, params);
}

async function select_ops_alert_notifications_2(params, client = pool) {
  return client.query(`SELECT alert_id,job_code,subject,summary,occurrence_count,last_send_error
       FROM ops.alert_notifications
      WHERE alert_id=ANY($1::bigint[])
      ORDER BY alert_id ASC`, params);
}

async function update_ops_alert_notifications_8(params, client = pool) {
  return client.query(`UPDATE ops.alert_notifications
          SET status='sent', send_attempts=0, recovery_attempts=0, last_sent_at=now(),
              next_send_at=now()+interval '6 hours', last_send_error=NULL,
              sending_started_at=NULL, updated_at=now()
        WHERE alert_id=ANY($1::bigint[]) AND status='sending'`, params);
}

async function update_ops_alert_notifications_9(params, client = pool) {
  return client.query(`UPDATE ops.alert_notifications
          SET status='send_failed', send_attempts=$2,
              next_send_at=CASE WHEN recovery_attempts < $3
                THEN now()+($4 || ' minutes')::interval ELSE NULL END,
              last_send_error=$5, sending_started_at=NULL, updated_at=now()
        WHERE alert_id=ANY($1::bigint[]) AND status='sending'`, params);
}

// 统一的「按证据关闭」入口（复验 RR-03-A/B/C）：所有关闭路径共用这一条原子语句，一次核对三件事——
//   1) 告警仍是未关闭状态；
//   2) 告警版本没有被推进（last_seen_at <= 判定时读到的版本，全精度文本比较）；
//   3) 该告警类型自己的恢复证据在 UPDATE 这一刻仍然成立：
//      - 合同类：消费的那条验证记录 contract_ok=true、晚于告警、且仍是该作用域最新一条
//        （NOT EXISTS 更晚的记录）。这样「新失败已入库、告警 last_seen_at 还没 upsert」的窗口也关不掉；
//      - Worker 离线：必须存在一条晚于告警 last_seen_at 且仍在 2 分钟窗口内的在线心跳。
//        判定时读到的在线心跳若发生在故障之前，就不是这条故障的恢复证据（复验 RR-03-C）。
// touchReconcile=true 时保留历史扫描的 last_checked_at/next_check_at 语义。
async function resolve_alert_with_evidence(params, client = pool) {
  const normalized = Array.isArray(params) ? params.slice(0, 8) : [];
  while (normalized.length < 8) normalized.push(null);
  return client.query(`UPDATE ops.alert_notifications a
          SET status='resolved', resolved_at=now(), sending_started_at=NULL, updated_at=now(),
              last_checked_at = CASE WHEN $4::boolean THEN now() ELSE last_checked_at END,
              next_check_at = CASE WHEN $4::boolean THEN NULL ELSE next_check_at END
        WHERE a.alert_id=$1
          AND a.status NOT IN ('resolved','acknowledged')
          AND a.alert_type NOT IN ('recovery','worker_recovered','job_overdue_recovered','external_api_switch','external_api_interface_failover')
          AND ($2::timestamptz IS NULL OR a.last_seen_at <= $2::timestamptz)
          AND (
            a.alert_type <> 'source_contract'
            OR EXISTS (
              SELECT 1 FROM ops.source_contract_verifications v
               WHERE v.verification_id = $3::bigint
                 AND v.contract_ok = true
                 AND v.checked_at > a.last_seen_at
                 AND NOT EXISTS (
                   SELECT 1 FROM ops.source_contract_verifications n
                    WHERE n.source = v.source AND n.api_name = v.api_name
                      AND (n.checked_at, n.verification_id) > (v.checked_at, v.verification_id)
                 )
            )
          )
          AND (
            a.alert_type <> 'worker_offline'
            OR EXISTS (
              SELECT 1 FROM ops.worker_heartbeats w
               WHERE w.role='worker' AND w.status='running'
                 AND w.last_seen_at >= now()-interval '2 minutes'
                 AND w.last_seen_at > a.last_seen_at
            )
          )
          AND (
            a.scope_type IS DISTINCT FROM 'dataset'
            OR (
              $5::text IS NOT NULL AND $6::text IS NOT NULL AND $7::date IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM ops.dataset_partitions dp
                 WHERE dp.dataset_code = $5::text
                   AND dp.scope_key = $6::text
                   AND dp.partition_key = $7::date
                   AND dp.status = 'published'
                   AND NOT COALESCE(dp.is_stale, false)
                   AND dp.published_at IS NOT NULL
                   AND (a.last_seen_at IS NULL OR dp.published_at > a.last_seen_at)
                   AND (dp.diagnostics->>'query_status' IS NULL OR btrim(dp.diagnostics->>'query_status') = '' OR dp.diagnostics->>'query_status' IN ('success','passed','verified'))
                   AND (
                     (COALESCE($8::boolean, true) AND dp.diagnostics->>'quality_status' = 'passed')
                     OR (NOT COALESCE($8::boolean, true) AND (dp.diagnostics->>'quality_status' IS NULL OR dp.diagnostics->>'quality_status' = 'passed'))
                   )
              )
            )
          )
        RETURNING a.*`, normalized);
}

async function update_ops_alert_notifications_10(params, client = pool) {
  return client.query(`UPDATE ops.alert_notifications
          SET status='resolved',resolved_at=now(),sending_started_at=NULL,updated_at=now()
        WHERE alert_id=$1 AND status NOT IN ('resolved','acknowledged')
          AND alert_type NOT IN ('recovery','worker_recovered','job_overdue_recovered','external_api_switch','external_api_interface_failover')
        RETURNING *`, params);
}

async function select_ops_alert_notifications_3(params, client = pool) {
  return client.query(`SELECT *, last_seen_at::text AS last_seen_at_version FROM ops.alert_notifications
        WHERE scope_type='source_endpoint'
          AND status NOT IN ('resolved','acknowledged')
          AND alert_type NOT IN ('recovery','worker_recovered','job_overdue_recovered','external_api_switch','external_api_interface_failover')
        ORDER BY last_seen_at ASC, alert_id ASC LIMIT $1`, params);
}

async function update_ops_alert_notifications_11(params, client = pool) {
  return client.query(`UPDATE ops.alert_notifications
            SET status='resolved',resolved_at=now(),sending_started_at=NULL,updated_at=now()
          WHERE alert_id=$1 AND status NOT IN ('resolved','acknowledged')
          RETURNING *`, params);
}

async function select_ops_alert_notifications_4(params, client = pool) {
  return client.query(`SELECT *, last_seen_at::text AS last_seen_at_version FROM ops.alert_notifications
      WHERE status NOT IN ('resolved','acknowledged')
        AND alert_type NOT IN ('recovery','worker_recovered','job_overdue_recovered','external_api_switch','external_api_interface_failover')
        AND (last_checked_at IS NULL OR next_check_at IS NULL OR next_check_at <= now())
      ORDER BY CASE WHEN last_checked_at IS NULL THEN 0 ELSE 1 END,
               next_check_at ASC NULLS FIRST,last_checked_at ASC NULLS FIRST,last_seen_at ASC,alert_id ASC
      LIMIT $1`, params);
}

async function update_ops_alert_notifications_12(params, client = pool) {
  return client.query(`UPDATE ops.alert_notifications
            SET status='resolved',resolved_at=now(),last_checked_at=now(),next_check_at=NULL,sending_started_at=NULL,updated_at=now()
          WHERE alert_id=$1 AND status NOT IN ('resolved','acknowledged') RETURNING alert_id`, params);
}

async function update_ops_alert_notifications_13(params, client = pool) {
  return client.query(`UPDATE ops.alert_notifications
            SET last_checked_at=now(),next_check_at=now()+($2 || ' minutes')::interval,updated_at=now()
          WHERE alert_id=$1 AND status NOT IN ('resolved','acknowledged')`, params);
}

async function select_ops_dataset_partitions(params, client = pool) {
  return client.query(`SELECT dataset_code,scope_key,partition_key::text,diagnostics
       FROM ops.dataset_partitions
      WHERE status='partial_published' AND partition_key <= (CURRENT_DATE - INTERVAL '2 days')::date
      ORDER BY partition_key ASC,dataset_code ASC LIMIT $1`, params);
}

// 在线心跳查询：既回答「现在有没有在线 Worker」，也给出「这条在线证据是什么时刻」。
// 传 $1（告警的全精度 last_seen_at 文本）时只返回晚于该时刻的心跳 —— 恢复证据必须发生在故障
// 之后，顺序反过来会让故障前的心跳把故障之后新发生的离线告警关掉（复验 RR-03-C）。
// 时间比较放在 SQL 里做，不用 JS 比时间戳文本，避免时区表示或毫秒截断带来的偏差。
async function select_ops_worker_heartbeats(params, client = pool) {
  const afterVersion = Array.isArray(params) && params.length ? params[0] : null;
  return client.query(`SELECT worker_id, last_seen_at, last_seen_at::text AS last_seen_at_version
       FROM ops.worker_heartbeats
      WHERE role='worker' AND status='running' AND last_seen_at >= now()-interval '2 minutes'
        AND ($1::timestamptz IS NULL OR last_seen_at > $1::timestamptz)
      ORDER BY last_seen_at DESC LIMIT 1`, [afterVersion]);
}

async function update_ops_alert_notifications_14(params, client = pool) {
  return client.query(`UPDATE ops.alert_notifications
          SET status='resolved',resolved_at=now(),sending_started_at=NULL,updated_at=now()
        WHERE alert_id=$1 AND status NOT IN ('resolved','acknowledged')
        RETURNING *`, params);
}

async function select_ops_alert_notifications_5(params, client = pool) {
  return client.query(`SELECT *, last_seen_at::text AS last_seen_at_version FROM ops.alert_notifications WHERE alert_id=$1`, params);
}

async function update_ops_alert_notifications_15(params, client = pool) {
  return client.query(`UPDATE ops.alert_notifications
        SET status='pending', send_attempts=0, recovery_attempts=0,
            next_send_at=now(), last_send_error=NULL, updated_at=now()
      WHERE alert_id=$1 AND status <> 'sending'
      RETURNING *`, params);
}

async function update_ops_alert_notifications_16(params, client = pool) {
  return client.query(`UPDATE ops.alert_notifications SET status='acknowledged',acknowledged_at=now(),updated_at=now() WHERE alert_id=$1 RETURNING *`, params);
}

const ACTIVE_ALERT_WHERE = `status NOT IN ('resolved','acknowledged')
        AND NOT (alert_type IN ('recovery','worker_recovered','job_overdue_recovered','external_api_switch','external_api_interface_failover')
          AND status IN ('sent','suppressed'))
        AND NOT (alert_type='failure_warning' AND EXISTS (
          SELECT 1 FROM ops.alert_notifications newer
           WHERE newer.slot_id=ops.alert_notifications.slot_id
             AND newer.alert_type='failure'
             AND newer.status NOT IN ('resolved','acknowledged')
        ))
        AND NOT (alert_type='late' AND EXISTS (
          SELECT 1 FROM ops.alert_notifications blocker
           WHERE blocker.slot_id=ops.alert_notifications.slot_id
             AND blocker.alert_type='dependency_blocked'
             AND blocker.status NOT IN ('resolved','acknowledged')
        ))`;

function activeAlertWhereForAlias(alias) {
  return ACTIVE_ALERT_WHERE
    .replace(/ops\.alert_notifications\./g, `${alias}.`)
    .replace(/(?<![.\w])status\b/g, `${alias}.status`);
}

// 告警列表分页：待处理/历史两种口径，活动告警口径由 ACTIVE_ALERT_WHERE 定义。
// 同一来源/接口或数据集、业务日和故障类型只返回最新一条代表记录，
// 其余记录放进 group_items，页面可以展开查看受影响槽位和作用域。
async function listAlertPage(params, client = pool) {
  const activeWhere = activeAlertWhereForAlias('a');
  return client.query(
    `WITH candidate AS (
       SELECT a.*, s.business_date::text AS business_date,
              s.status AS slot_status, s.next_attempt_at AS slot_next_attempt_at,
              CASE
                WHEN a.scope_type IN ('source_endpoint','dataset') THEN concat_ws('|', a.scope_type, a.scope_key,
                  COALESCE(s.business_date::text, ''), CASE WHEN a.alert_type='failure_warning' THEN 'failure' ELSE a.alert_type END)
                ELSE concat_ws('|', COALESCE(a.scope_type, a.job_code, ''), COALESCE(a.scope_key, a.job_code, ''),
                  COALESCE(s.business_date::text, ''), CASE WHEN a.alert_type='failure_warning' THEN 'failure' ELSE a.alert_type END)
              END AS root_cause_group_key
         FROM ops.alert_notifications a
         LEFT JOIN (SELECT slot_id, business_date, status, next_attempt_at FROM ops.job_schedule_slots) s ON s.slot_id=a.slot_id
        WHERE ($1::boolean = false OR (${activeWhere}))
          AND ($2::text IS NULL OR a.status=$2)
          AND ($3::boolean = false OR a.status IN ('resolved','acknowledged'))
     ), grouped AS (
       SELECT root_cause_group_key,
              COUNT(*)::int AS group_count,
              ARRAY_AGG(alert_id ORDER BY last_seen_at DESC, alert_id DESC) AS group_alert_ids,
              MAX(last_seen_at) AS group_last_seen_at,
              JSONB_AGG(JSONB_BUILD_OBJECT(
                'alertId', alert_id, 'alertKey', alert_key, 'alertType', alert_type,
                'severity', severity, 'status', status, 'jobCode', job_code,
                'slotId', slot_id, 'slotStatus', slot_status, 'slotNextAttemptAt', slot_next_attempt_at,
                'scopeType', scope_type, 'scopeKey', scope_key,
                'businessDate', business_date, 'subject', subject, 'summary', summary,
                'lastSeenAt', last_seen_at
              ) ORDER BY last_seen_at DESC, alert_id DESC) AS group_items
         FROM candidate
        GROUP BY root_cause_group_key
     )
     SELECT c.*, g.group_count, g.group_alert_ids, g.group_items
       FROM candidate c
       JOIN grouped g USING (root_cause_group_key)
      WHERE c.alert_id = (
        SELECT c2.alert_id FROM candidate c2
         WHERE c2.root_cause_group_key=c.root_cause_group_key
         ORDER BY c2.last_seen_at DESC, c2.alert_id DESC LIMIT 1
      )
      ORDER BY g.group_last_seen_at DESC, c.alert_id DESC LIMIT $4`,
    [params.open, params.exact, params.history, params.limit],
  );
}

// 后台任务总览按“归并组”计数，必须与 listAlertPage 使用同一根因键和活动告警口径，
// 否则页面显示一行、汇总却按原始告警条数统计，运维无法对账。
async function countAlertGroupsByStatus(client = pool) {
  const activeWhere = activeAlertWhereForAlias('a');
  return client.query(
    `WITH candidate AS (
       SELECT a.status, a.alert_id, a.last_seen_at,
              CASE
                WHEN a.scope_type IN ('source_endpoint','dataset') THEN concat_ws('|', a.scope_type, a.scope_key,
                  COALESCE(s.business_date::text, ''), CASE WHEN a.alert_type='failure_warning' THEN 'failure' ELSE a.alert_type END)
                ELSE concat_ws('|', COALESCE(a.scope_type, a.job_code, ''), COALESCE(a.scope_key, a.job_code, ''),
                  COALESCE(s.business_date::text, ''), CASE WHEN a.alert_type='failure_warning' THEN 'failure' ELSE a.alert_type END)
              END AS root_cause_group_key
         FROM ops.alert_notifications a
         LEFT JOIN (SELECT slot_id, business_date FROM ops.job_schedule_slots) s ON s.slot_id=a.slot_id
        WHERE ${activeWhere}
     ), grouped AS (
       SELECT root_cause_group_key, (array_agg(status ORDER BY last_seen_at DESC, alert_id DESC))[1] AS status
         FROM candidate GROUP BY root_cause_group_key
     )
     SELECT status, COUNT(*)::int AS count FROM grouped GROUP BY status ORDER BY status`,
  );
}

// 通用语句执行入口：供「可注入查询器」的默认实现使用，连接与执行留在数据层
async function runQuery(sql, params, client = pool) {
  return client.query(sql, params);
}


function loadRecentRecoverySequenceLayerQuery1(executor, parts, ...args) { return executor(`SELECT slot_id,job_code,status,business_date,scheduled_for,request_payload,result_summary,data_as_of
       FROM ops.job_schedule_slots
      WHERE job_code=$1 AND business_date=$2::date AND scheduled_for>$3::timestamptz
        AND status = ANY($${parts[0]}::text[])
        AND ${parts[1]}
      ORDER BY scheduled_for DESC,slot_id DESC LIMIT $${parts[2]}`, ...args); }

// 跨业务日回退序列：同一任务、同一阶段、同一范围，原槽之后每个业务日只取最新一次运行。
// 每天只跑一次的任务在同一业务日内凑不出多次后续运行，历史告警会永久停在“证据不足”。
// 只放宽业务日，其余范围条件照旧进 WHERE；最新一个业务日若失败，它仍会作为该日唯一候选被取到。
function loadRecentRecoverySequenceLayerQuery2(executor, parts, ...args) { return executor(`SELECT DISTINCT ON (business_date) slot_id,job_code,status,business_date,scheduled_for,request_payload,result_summary,data_as_of
       FROM ops.job_schedule_slots
      WHERE job_code=$1 AND business_date>$2::date AND scheduled_for>$3::timestamptz
        AND status = ANY($${parts[0]}::text[])
        AND ${parts[1]}
      ORDER BY business_date DESC,scheduled_for DESC,slot_id DESC LIMIT $${parts[2]}`, ...args); }

function verifyAlertScopeLayerQuery1(executor, parts, ...args) { return executor(`SELECT slot_id,job_code,business_date,status,scheduled_for,updated_at,updated_at::text AS updated_at_exact,
              request_payload,result_summary,data_as_of
         FROM ops.job_schedule_slots WHERE slot_id=$1`, ...args); }

function verifyAlertScopeLayerQuery2(executor, parts, ...args) { return executor(`SELECT slot_id,status,business_date,scheduled_for,request_payload,result_summary
         FROM ops.job_schedule_slots WHERE job_code=$1
        ORDER BY scheduled_for DESC,slot_id DESC LIMIT 3`, ...args); }

function verifyAlertScopeLayerQuery3(executor, parts, ...args) { return executor(`SELECT dataset_code,scope_key,partition_key::text,status,is_stale,diagnostics,published_at,updated_at
         FROM ops.dataset_partitions
        WHERE dataset_code=$1 AND scope_key=$2 AND partition_key=$3::date
        ORDER BY updated_at DESC LIMIT 1`, ...args); }

function verifyAlertScopeLayerQuery4(executor, parts, ...args) { return executor(`SELECT r.consecutive_fallback_count,r.last_primary_success_at
           FROM ops.source_endpoint_runtime r
           JOIN ops.data_sources ds ON ds.source_id=r.source_id
          WHERE ds.source_code=$1 AND r.api_name=$2`, ...args); }

// 实源合同验证留证（迁移 183 / 复验 RV-04）：恢复判定只认 `contract_ok=true` 的记录，
// 普通 HTTP 200 只刷新熔断表的 last_success_at，不能顶替合同复验。
function insert_ops_source_contract_verifications(params, client = pool) {
  return client.query(`INSERT INTO ops.source_contract_verifications(source,api_name,status,contract_ok,detail,sample,checked_at)
     VALUES($1,$2,$3,$4,$5,$6::jsonb,now())
     RETURNING verification_id, checked_at`, params);
}

function loadSourceContractVerifications(executor, allApis, params) {
  // 判定要按「最新一条」下结论（复验 RR-03）：同 checked_at 时用自增 id 兜底，避免次序不稳定。
  const sql = allApis
    ? `SELECT verification_id,source,api_name,status,contract_ok,detail,checked_at
         FROM ops.source_contract_verifications WHERE source=$1
        ORDER BY checked_at DESC, verification_id DESC LIMIT $2`
    : `SELECT verification_id,source,api_name,status,contract_ok,detail,checked_at
         FROM ops.source_contract_verifications WHERE source=$1 AND api_name=$2
        ORDER BY checked_at DESC, verification_id DESC LIMIT $3`;
  return executor(sql, params);
}

function loadScopedCircuits(executor, allApis, params) {
  const sql = allApis
    ? `SELECT source,api_name,state,recover_at,last_success_at,updated_at
           FROM ops.external_circuits WHERE source=$1 ORDER BY updated_at DESC`
    : `SELECT source,api_name,state,recover_at,last_success_at,updated_at
           FROM ops.external_circuits WHERE source=$1 AND api_name=$2 ORDER BY updated_at DESC`;
  return executor(sql, params);
}

module.exports = {
  loadScopedCircuits,
  insert_ops_source_contract_verifications,
  loadSourceContractVerifications,
  loadRecentRecoverySequenceLayerQuery1, loadRecentRecoverySequenceLayerQuery2, verifyAlertScopeLayerQuery1, verifyAlertScopeLayerQuery2, verifyAlertScopeLayerQuery3, verifyAlertScopeLayerQuery4,
  runQuery,
  ACTIVE_ALERT_WHERE,
  listAlertPage,
  countAlertGroupsByStatus,
  claimAlertDelivery,
  claimRecoverySummaryAlerts,
  loadResolutionCandidates,
  insert_ops_alert_notifications,
  update_ops_alert_notifications,
  update_ops_alert_notifications_1,
  update_ops_alert_notifications_2,
  update_ops_alert_notifications_3,
  update_ops_alert_notifications_4,
  update_ops_alert_notifications_5,
  update_ops_alert_notifications_6,
  update_ops_alert_notifications_7,
  select_ops_alert_notifications,
  select_data,
  select_ops_alert_notifications_1,
  select_ops_alert_notifications_2,
  update_ops_alert_notifications_8,
  update_ops_alert_notifications_9,
  update_ops_alert_notifications_10,
  update_ops_alert_notifications_11,
  update_ops_alert_notifications_12,
  update_ops_alert_notifications_14,
  resolve_alert_with_evidence,
  select_ops_alert_notifications_3,
  update_ops_alert_notifications_11,
  select_ops_alert_notifications_4,
  update_ops_alert_notifications_12,
  update_ops_alert_notifications_13,
  select_ops_dataset_partitions,
  select_ops_worker_heartbeats,
  update_ops_alert_notifications_14,
  select_ops_alert_notifications_5,
  update_ops_alert_notifications_15,
  update_ops_alert_notifications_16,
};

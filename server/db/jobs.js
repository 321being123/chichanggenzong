// 本文件由 server/db.js 物理拆分而来，函数体未改动，仅调整文件归属。
const { pool, crypto, fs, path, DATA_DIR, DEFAULT_FEE_SETTINGS } = require('./connection');
const { uid, round, bulkInsert, hashPwd, safeEqual, verifyPwd, hashString } = require('./util');
const { sanitizeJobError } = require('../services/jobErrorSanitizer');
// 咨询锁必须占住一条专用连接，否则连接归还连接池即释放。用 Map 持有直到 releaseJob。
const _jobClients = {};

async function tryClaimJob(job) {
  const client = await pool.connect();
  const key = hashString(job);
  try {
    const { rows } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [key]);
    if (rows[0] && rows[0].ok) {
      _jobClients[job] = client;
      return true;
    }
  } catch (e) {}
  client.release();
  return false;
}
async function releaseJob(job) {
  const client = _jobClients[job];
  if (!client) return;
  const key = hashString(job);
  await client.query('SELECT pg_advisory_unlock($1)', [key]).catch(() => {});
  client.release();
  delete _jobClients[job];
}
async function startJobRun(job, triggerType = 'scheduled') {
  // 持久化执行器已在父进程为计划实例建立唯一 job_runs；子进程不得再写嵌套成功记录。
  if (process.env.DURABLE_JOB_RUN === '1') return null;
  const { rows } = await pool.query(
    "INSERT INTO job_runs (job, status, started_at, locked_until, trigger_type) VALUES ($1, 'running', now(), now() + interval '1 hour', $2) RETURNING id",
    [job, triggerType]
  );
  return rows[0] ? rows[0].id : null;
}
async function finishJobRun(id, ok, detail) {
  if (!id || process.env.DURABLE_JOB_RUN === '1') return;
  await pool.query(
    "UPDATE job_runs SET status=$2, finished_at=now(), detail=COALESCE($3,'') WHERE id=$1",
    [id, ok ? 'done' : 'failed', sanitizeJobError(detail || '', 4000)]
  );
}

const FREQUENT_COLLAPSIBLE_RUN_JOBS = new Set(['site_analytics_rollup', 'convertible_bond_quotes_refresh']);

function cnDayOfTimestamp(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts).slice(0, 10);
  const shanghai = new Date(d.getTime() + 8 * 3600000);
  return shanghai.toISOString().slice(0, 10);
}

function cnClockOfTimestamp(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const shanghai = new Date(d.getTime() + 8 * 3600000);
  return shanghai.toISOString().slice(11, 16);
}

function collapseFrequentJobRuns(rows) {
  const result = [];
  const groups = new Map();
  for (const row of rows) {
    const day = cnDayOfTimestamp(row.started_at || row.finished_at);
    const collapsible = FREQUENT_COLLAPSIBLE_RUN_JOBS.has(String(row.job || ''))
      && String(row.status || '') === 'done'
      && day !== '';
    if (!collapsible) {
      result.push(row);
      continue;
    }
    const key = `${row.job}|${day}`;
    let group = groups.get(key);
    if (!group) {
      group = { items: [], placeholderIndex: result.length, day };
      groups.set(key, group);
      result.push(null);
    }
    group.items.push(row);
  }
  for (const group of groups.values()) {
    const items = group.items;
    const latest = items[0];
    if (items.length === 1) {
      result[group.placeholderIndex] = latest;
      continue;
    }
    const earliest = items[items.length - 1];
    const startClock = cnClockOfTimestamp(earliest.started_at);
    const endClock = cnClockOfTimestamp(latest.started_at || latest.finished_at);
    const latestDetail = String(latest.detail || '').trim();
    const summaryPrefix = startClock && endClock
      ? `当日合并 ${items.length} 次成功执行（${startClock} - ${endClock}）`
      : `当日合并 ${items.length} 次成功执行`;
    result[group.placeholderIndex] = {
      ...latest,
      collapsed_count: items.length,
      collapsed_date: group.day,
      first_started_at: earliest.started_at,
      detail: latestDetail ? `${summaryPrefix}；最新：${latestDetail}` : summaryPrefix,
    };
  }
  return result.filter(Boolean);
}

// ====== 管理后台：定时任务执行记录（监控用）======
// 返回最近若干条执行记录 + 每个任务的最近一次状态汇总
async function adminJobRuns(limit = 50) {
  const lim = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
  const fetchLim = Math.min(Math.max(lim * 4, 200), 400);
  const recent = await pool.query(
    'SELECT id, job, status, started_at, finished_at, detail, slot_id, attempt_no, trigger_type, worker_id, heartbeat_at, error_code, error_type, external_call_count, external_sources, datasets FROM job_runs ORDER BY id DESC LIMIT $1',
    [fetchLim]
  );
  const summary = await pool.query(
    'SELECT DISTINCT ON (job) job, status, started_at, finished_at, detail, slot_id, attempt_no, trigger_type FROM job_runs ORDER BY job, id DESC'
  );
  const sanitizedRecent = recent.rows.map(row => ({ ...row, detail: sanitizeJobError(row.detail || '', 4000) }));
  return {
    recent: collapseFrequentJobRuns(sanitizedRecent).slice(0, lim),
    summary: summary.rows.map(row => ({ ...row, detail: sanitizeJobError(row.detail || '', 4000) })),
  };
}

// ====== 管理后台：平台概览聚合（供后台仪表盘）======
// 后台管理人员（adminUsers）统计口径与 requireStaff / isStaffActor 严格同源：
// 仅统计当前状态为 active、主体一致且持有未过期启用角色（含任一 scope='admin' 动作权限）的有效员工。
const DEFAULT_ADMIN_PERMISSIONS = Object.freeze([
  'holdings_review.handle', 'holdings_review.assign',
  'course.admin_all', 'course.manage', 'course.grade',
  'articles.moderate',
  'feedback.read', 'feedback.read_private', 'feedback.handle', 'feedback.assign',
  'feedback.moderate', 'feedback.update_status', 'feedback.manage_routing', 'feedback.release', 'feedback.verify',
  'users.read', 'users.status', 'users.reset_password', 'users.delete',
  'system.overview_read', 'audit.read', 'analytics.read', 'analytics.journey_read',
  'settings.read', 'settings.write',
  'brokers.read', 'brokers.write',
  'integrations.read', 'integrations.write',
  'jobs.read', 'jobs.run', 'jobs.backfill', 'jobs.alerts',
  'arbitrage.read', 'arbitrage.review', 'arbitrage.sync',
  'access.manage', 'notifications.broadcast', 'ops.manage', 'users.manage',
]);

async function adminOverview(adminPermissions) {
  const staffPermissions = Array.isArray(adminPermissions) && adminPermissions.length
    ? adminPermissions
    : DEFAULT_ADMIN_PERMISSIONS;
  const [u, admin, dis, acct, today, asset] = await Promise.all([
    pool.query('SELECT COUNT(*)::int AS c FROM users'),
    pool.query(
      `SELECT COUNT(*)::int AS c
         FROM public.users u
        WHERE u.status = 'active'
          AND EXISTS (
            SELECT 1
              FROM public.auth_member_roles mr
              JOIN public.auth_roles ar ON ar.code = mr.role_code AND ar.is_active = TRUE
              JOIN public.auth_role_permissions rp ON rp.role_code = ar.code
             WHERE mr.username = u.username
               AND mr.subject_id = u.subject_id
               AND (mr.expires_at IS NULL OR mr.expires_at > now())
               AND rp.permission = ANY($1::text[])
          )`,
      [staffPermissions]
    ),
    pool.query("SELECT COUNT(*)::int AS c FROM users WHERE status<>'active'"),
    pool.query('SELECT COUNT(*)::int AS c FROM accounts'),
    pool.query('SELECT COUNT(*)::int AS c FROM users WHERE created_at::date = CURRENT_DATE'),
    pool.query(`SELECT COALESCE(SUM(total_asset),0)::float8 AS s FROM (
      SELECT total_asset, ROW_NUMBER() OVER (PARTITION BY username, account_name ORDER BY nav_date DESC) rn
      FROM nav_history
    ) t WHERE rn=1`)
  ]);
  return {
    totalUsers: u.rows[0].c,
    adminUsers: admin.rows[0].c,
    disabledUsers: dis.rows[0].c,
    totalAccounts: acct.rows[0].c,
    todayNewUsers: today.rows[0].c,
    totalAsset: Number(asset.rows[0].s || 0)
  };
}

// ====== 后台：平台配置（key/value，DB 优先于 env）======
module.exports = {
  tryClaimJob,
  releaseJob,
  startJobRun,
  finishJobRun,
  adminJobRuns,
  collapseFrequentJobRuns,
  adminOverview,
  DEFAULT_ADMIN_PERMISSIONS,
};

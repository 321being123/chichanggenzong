'use strict';

// 净值历史最早影响日重算队列与夜间只读对账隔离仓储（2026-12-28 Item 09）
// 纯参数化 SQL，严禁业务逻辑或外部请求。

const { pool } = require('../db/connection');

function queryOf(executor) {
  if (typeof executor === 'function') return executor;
  if (executor && typeof executor.query === 'function') return executor.query.bind(executor);
  return pool.query.bind(pool);
}

function normalizeDate(value) {
  if (!value) return null;
  if (value instanceof Date) {
    const t = value.getTime();
    if (!Number.isFinite(t)) return null;
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(value);
  }
  const s = String(value).trim();
  const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
}

// 按账户合并最早影响日：遇更早修订自动取 LEAST(earliest_date)，并原子递增 input_revision；
// 防止较晚完成的重算批次覆盖期间新到达的更早修订。
async function enqueueEarliestReplay({
  accountId,
  username,
  accountName,
  earliestDate,
  anchorDate = null,
  reason = 'mutation',
}, executor = pool) {
  const day = normalizeDate(earliestDate);
  const acctId = String(accountId || '').trim();
  if (!acctId || !day) return null;
  const anchor = normalizeDate(anchorDate);
  const reasonText = String(reason || 'mutation').slice(0, 64);
  const run = queryOf(executor);
  const result = await run(
    `INSERT INTO ops.nav_replay_queue
       (account_id, username, account_name, earliest_date, anchor_date, input_revision, status, trigger_reasons, updated_at)
     VALUES ($1, $2, $3, $4::date, $5::date, 1, 'pending', jsonb_build_array($6::text), now())
     ON CONFLICT (account_id) DO UPDATE SET
       username = EXCLUDED.username,
       account_name = EXCLUDED.account_name,
       earliest_date = CASE
         WHEN ops.nav_replay_queue.status = 'completed' THEN EXCLUDED.earliest_date
         ELSE LEAST(ops.nav_replay_queue.earliest_date, EXCLUDED.earliest_date)
       END,
       anchor_date = CASE
         WHEN ops.nav_replay_queue.status = 'completed' THEN EXCLUDED.anchor_date
         WHEN ops.nav_replay_queue.anchor_date IS NULL THEN EXCLUDED.anchor_date
         WHEN EXCLUDED.anchor_date IS NULL THEN ops.nav_replay_queue.anchor_date
         ELSE LEAST(ops.nav_replay_queue.anchor_date, EXCLUDED.anchor_date)
       END,
       input_revision = ops.nav_replay_queue.input_revision + 1,
       status = 'pending',
       last_error = NULL,
       trigger_reasons = (
         SELECT COALESCE(jsonb_agg(r), '[]'::jsonb)
         FROM (
           SELECT DISTINCT r
             FROM jsonb_array_elements_text(
               COALESCE(ops.nav_replay_queue.trigger_reasons, '[]'::jsonb) || jsonb_build_array($6::text)
             ) AS r
           LIMIT 20
         ) dedup
       ),
       updated_at = now()
     RETURNING account_id, username, account_name,
               to_char(earliest_date, 'YYYY-MM-DD') AS earliest_date,
               to_char(anchor_date, 'YYYY-MM-DD') AS anchor_date,
               input_revision, status`,
    [acctId, String(username || ''), String(accountName || ''), day, anchor, reasonText],
  );
  return result && result.rows ? (result.rows[0] || null) : null;
}

async function readReplayQueueEntry(accountId, executor = pool) {
  const acctId = String(accountId || '').trim();
  if (!acctId) return null;
  const run = queryOf(executor);
  const result = await run(
    `SELECT account_id, username, account_name,
            to_char(earliest_date, 'YYYY-MM-DD') AS earliest_date,
            to_char(anchor_date, 'YYYY-MM-DD') AS anchor_date,
            input_revision, status,
            to_char(last_completed_date, 'YYYY-MM-DD') AS last_completed_date,
            remaining_dates, trigger_reasons, last_error, updated_at
       FROM ops.nav_replay_queue
      WHERE account_id = $1
      LIMIT 1`,
    [acctId],
  );
  return result && result.rows ? (result.rows[0] || null) : null;
}

async function listPendingReplayQueue(limit = 50, executor = pool) {
  const maxRows = Math.max(1, Math.min(500, Number(limit) || 50));
  const run = queryOf(executor);
  const result = await run(
    `SELECT account_id, username, account_name,
            to_char(earliest_date, 'YYYY-MM-DD') AS earliest_date,
            to_char(anchor_date, 'YYYY-MM-DD') AS anchor_date,
            input_revision, status,
            to_char(last_completed_date, 'YYYY-MM-DD') AS last_completed_date,
            remaining_dates, trigger_reasons, last_error, updated_at
       FROM ops.nav_replay_queue
      WHERE status IN ('pending', 'running')
      ORDER BY earliest_date ASC, updated_at ASC
      LIMIT $1`,
    [maxRows],
  );
  return result && Array.isArray(result.rows) ? result.rows : [];
}

// 仅当 input_revision 与本次开始读取时一致（且满足 pending 或超时僵尸 running 回收条件）才更新进度或标记 completed；
// 每次领取（status='running' 且 requirePending=true）都会原子递增 input_revision 作为唯一领取令牌并返回新值，
// 使过期执行者（A）即使在同一次业务输入下被超时接管（B）后也绝无法覆盖 B 的结果或清除缺口。
// 僵尸 running 判定优先使用 DB 时钟 now() - staleRunningMs（消除应用与数据库时钟偏差）。
async function updateReplayProgress({
  accountId,
  expectedRevision,
  status,
  lastCompletedDate = null,
  remainingDates = [],
  lastError = null,
  requirePending = false,
  requireStatus = null,
  allowStaleRunningBefore = null,
  staleRunningMs = null,
}, executor = pool) {
  const acctId = String(accountId || '').trim();
  if (!acctId) return { updated: false, row: null };
  const run = queryOf(executor);
  const useDbInterval = staleRunningMs != null && Number.isFinite(Number(staleRunningMs)) && Number(staleRunningMs) >= 0;
  const staleSecs = useDbInterval ? Number(staleRunningMs) / 1000 : null;
  const staleCutoff = (!useDbInterval && allowStaleRunningBefore) ? new Date(allowStaleRunningBefore).toISOString() : null;
  const isClaim = Boolean(requirePending) && String(status || '') === 'running';
  const reqStatus = requireStatus ? String(requireStatus) : null;
  const result = await run(
    `UPDATE ops.nav_replay_queue
        SET status = $3,
            input_revision = CASE WHEN $10::boolean THEN input_revision + 1 ELSE input_revision END,
            last_completed_date = COALESCE($4::date, last_completed_date),
            remaining_dates = $5::jsonb,
            last_error = $6,
            updated_at = now()
      WHERE account_id = $1
        AND input_revision = $2
        AND ($11::text IS NULL OR status = $11::text)
        AND (
          $7::boolean = false
          OR status = 'pending'
          OR (status = 'running' AND $9::double precision IS NOT NULL AND updated_at < now() - make_interval(secs => $9::double precision))
          OR (status = 'running' AND $9::double precision IS NULL AND $8::timestamptz IS NOT NULL AND updated_at < $8::timestamptz)
        )
      RETURNING account_id, input_revision, status,
                to_char(earliest_date, 'YYYY-MM-DD') AS earliest_date,
                to_char(last_completed_date, 'YYYY-MM-DD') AS last_completed_date`,
    [
      acctId,
      Number(expectedRevision),
      String(status || 'pending'),
      normalizeDate(lastCompletedDate),
      JSON.stringify(Array.isArray(remainingDates) ? remainingDates : []),
      lastError ? String(lastError).slice(0, 500) : null,
      Boolean(requirePending),
      staleCutoff,
      staleSecs,
      isClaim,
      reqStatus,
    ],
  );
  const row = result && result.rows ? (result.rows[0] || null) : null;
  return { updated: Boolean(row), row };
}

// 2026-12-29 F-03：直接从队列真表统计全部未完成状态，严禁靠内存循环差值估算 remainingCount。
async function countUnfinishedReplayQueue(executor = pool) {
  const run = queryOf(executor);
  const result = await run(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'pending')::int AS pending_count,
       COUNT(*) FILTER (WHERE status = 'running')::int AS running_count,
       COUNT(*) FILTER (WHERE status = 'blocked')::int AS blocked_count
     FROM ops.nav_replay_queue
     WHERE status IN ('pending', 'running', 'blocked')`,
  );
  const row = (result && result.rows && result.rows[0]) || {};
  const pendingCount = Number(row.pending_count || 0);
  const runningCount = Number(row.running_count || 0);
  const blockedCount = Number(row.blocked_count || 0);
  return {
    pendingCount,
    runningCount,
    blockedCount,
    totalUnfinished: pendingCount + runningCount + blockedCount,
  };
}

async function isAccountQuarantined(accountId, executor = pool) {
  const acctId = String(accountId || '').trim();
  if (!acctId) return false;
  const run = queryOf(executor);
  const result = await run(
    `SELECT quarantined FROM ops.nav_reconcile_quarantine WHERE account_id = $1 LIMIT 1`,
    [acctId],
  );
  return Boolean(result && result.rows && result.rows[0] && result.rows[0].quarantined === true);
}

async function readQuarantineRecord(accountId, executor = pool) {
  const acctId = String(accountId || '').trim();
  if (!acctId) return null;
  const run = queryOf(executor);
  const result = await run(
    `SELECT account_id, username, account_name, quarantined,
            to_char(from_date, 'YYYY-MM-DD') AS from_date,
            to_char(to_date, 'YYYY-MM-DD') AS to_date,
            mismatch_count, sample_diffs, last_checked_at, quarantined_at, cleared_at,
            alert_scope, diagnostics, updated_at,
            updated_at::text AS updated_at_token,
            quarantined_at::text AS quarantined_at_token
       FROM ops.nav_reconcile_quarantine
      WHERE account_id = $1
      LIMIT 1`,
    [acctId],
  );
  return result && result.rows ? (result.rows[0] || null) : null;
}

// 2026-12-29 F-02 第五轮：使用 to_jsonb(t) 哈希每张实际参与核对表的**完整行内容**（涵盖 diagnostics、homepageBasis、
// externalTransfer、previousNav、evidence、calc_status、snapshot_at、source_priority、amount、amount_cny 等全部字段），
// 消除手写字段清单遗漏任何影响核对结果的依据字段的可能。
async function readAccountNavDigest(username, accountName, toDate = null, executor = pool) {
  const run = queryOf(executor);
  const endDate = normalizeDate(toDate);
  const result = await run(
    `SELECT
       (SELECT md5(COALESCE(string_agg(to_jsonb(t)::text, '|' ORDER BY t.nav_date), ''))
          FROM nav_history t
         WHERE t.username = $1 AND t.account_name = $2 AND ($3::date IS NULL OR t.nav_date <= $3::date)
       ) AS nav_digest,
       (SELECT md5(COALESCE(string_agg(to_jsonb(t)::text, '|' ORDER BY t.price_date, t.code, t.market), ''))
          FROM daily_prices t
         WHERE t.username = $1 AND t.account_name = $2 AND ($3::date IS NULL OR t.price_date <= $3::date)
       ) AS price_digest,
       (SELECT md5(COALESCE(string_agg(to_jsonb(t)::text, '|' ORDER BY t.date, t.id), ''))
          FROM cash_flows t
         WHERE t.username = $1 AND t.account_name = $2 AND ($3::date IS NULL OR t.date <= $3::date)
       ) AS cf_digest,
       (SELECT md5(COALESCE(string_agg(to_jsonb(t)::text, '|' ORDER BY t.id), ''))
          FROM trades t
         WHERE t.username = $1 AND t.account_name = $2 AND ($3::date IS NULL OR COALESCE(t.trade_date_d, t.date::date) <= $3::date)
       ) AS trade_digest,
       (SELECT md5(COALESCE(string_agg(to_jsonb(t)::text, '|' ORDER BY t.snapshot_date, t.instrument_code, t.source), ''))
          FROM nav_position_snapshots t
         WHERE t.username = $1 AND t.account_name = $2 AND ($3::date IS NULL OR t.snapshot_date <= $3::date)
       ) AS snap_digest,
       (SELECT md5(COALESCE(string_agg(to_jsonb(t)::text, '|' ORDER BY t.rate_date, t.source_id), ''))
          FROM market.fx_rates t
         WHERE t.base_currency = 'HKD' AND t.quote_currency = 'CNY' AND ($3::date IS NULL OR t.rate_date <= $3::date)
       ) AS fx_digest,
       (SELECT md5(COALESCE(to_jsonb(t)::text, ''))
          FROM accounts t
         WHERE t.username = $1 AND t.account_name = $2
         LIMIT 1
       ) AS acct_digest`,
    [String(username || ''), String(accountName || ''), endDate],
  );
  const row = (result && result.rows && result.rows[0]) || {};
  return [
    row.nav_digest || '',
    row.price_digest || '',
    row.cf_digest || '',
    row.trade_digest || '',
    row.snap_digest || '',
    row.fx_digest || '',
    row.acct_digest || '',
  ].join('|');
}

async function setAccountQuarantine({
  accountId,
  username,
  accountName,
  fromDate = null,
  toDate = null,
  mismatchCount = 1,
  sampleDiffs = [],
  alertScope = null,
  diagnostics = {},
}, executor = pool) {
  const acctId = String(accountId || '').trim();
  if (!acctId) return null;
  const run = queryOf(executor);
  const result = await run(
    `INSERT INTO ops.nav_reconcile_quarantine
       (account_id, username, account_name, quarantined, from_date, to_date, mismatch_count,
        sample_diffs, last_checked_at, quarantined_at, alert_scope, diagnostics, updated_at)
     VALUES ($1, $2, $3, true, $4::date, $5::date, $6, $7::jsonb, now(), now(), $8, $9::jsonb, now())
     ON CONFLICT (account_id) DO UPDATE SET
       username = EXCLUDED.username,
       account_name = EXCLUDED.account_name,
       quarantined = true,
       from_date = COALESCE(LEAST(ops.nav_reconcile_quarantine.from_date, EXCLUDED.from_date), EXCLUDED.from_date, ops.nav_reconcile_quarantine.from_date),
       to_date = COALESCE(GREATEST(ops.nav_reconcile_quarantine.to_date, EXCLUDED.to_date), EXCLUDED.to_date, ops.nav_reconcile_quarantine.to_date),
       mismatch_count = EXCLUDED.mismatch_count,
       sample_diffs = EXCLUDED.sample_diffs,
       last_checked_at = now(),
       quarantined_at = COALESCE(ops.nav_reconcile_quarantine.quarantined_at, now()),
       alert_scope = EXCLUDED.alert_scope,
       diagnostics = EXCLUDED.diagnostics,
       updated_at = now()
     RETURNING account_id, quarantined, mismatch_count, alert_scope`,
    [
      acctId,
      String(username || ''),
      String(accountName || ''),
      normalizeDate(fromDate),
      normalizeDate(toDate),
      Math.max(1, Number(mismatchCount) || 1),
      JSON.stringify(Array.isArray(sampleDiffs) ? sampleDiffs.slice(0, 20) : []),
      alertScope || `nav_reconcile:${acctId}`,
      JSON.stringify(diagnostics && typeof diagnostics === 'object' ? diagnostics : {}),
    ],
  );
  return result && result.rows ? (result.rows[0] || null) : null;
}

async function clearAccountQuarantine(accountId, diagnostics = {}, executor = pool) {
  const acctId = String(accountId || '').trim();
  if (!acctId) return null;
  const run = queryOf(executor);
  const expectedUpdatedAt = diagnostics && diagnostics.expectedUpdatedAtToken ? String(diagnostics.expectedUpdatedAtToken) : null;
  const expectedQuarantinedAt = diagnostics && diagnostics.expectedQuarantinedAtToken ? String(diagnostics.expectedQuarantinedAtToken) : null;
  const cleanDiag = { ...(diagnostics && typeof diagnostics === 'object' ? diagnostics : {}) };
  delete cleanDiag.expectedUpdatedAtToken;
  delete cleanDiag.expectedQuarantinedAtToken;
  const result = await run(
    `UPDATE ops.nav_reconcile_quarantine
        SET quarantined = false,
            mismatch_count = 0,
            last_checked_at = now(),
            cleared_at = now(),
            diagnostics = COALESCE(diagnostics, '{}'::jsonb) || $2::jsonb,
            updated_at = now()
      WHERE account_id = $1
        AND quarantined = true
        AND ($3::text IS NULL OR updated_at::text = $3)
        AND ($4::text IS NULL OR quarantined_at::text = $4)
      RETURNING account_id, quarantined, cleared_at`,
    [acctId, JSON.stringify(cleanDiag), expectedUpdatedAt, expectedQuarantinedAt],
  );
  return result && result.rows ? (result.rows[0] || null) : null;
}

// 2026-12-29 F-02 第三轮：在同一事务内加行锁（accounts FOR UPDATE、隔离行 FOR UPDATE、目标区间 nav_history FOR SHARE），
// 复核输入摘要与目标日分区状态后才执行解除隔离，彻底封堵“二次摘要读取后、解除 SQL 前数据变更”竞态窗口。
async function clearAccountQuarantineIfUnchanged({
  accountId,
  username,
  accountName,
  targetDate,
  expectedDigest,
  expectedUpdatedAtToken = null,
  expectedQuarantinedAtToken = null,
  diagnostics = {},
  checkPartitionFn = null,
}) {
  const acctId = String(accountId || '').trim();
  if (!acctId || !expectedDigest) {
    return { cleared: false, reason: 'missing_pre_digest' };
  }
  const { withTransaction } = require('../db/transaction');
  return withTransaction(async (runner) => {
    // 1. 先锁账户行与隔离行（与 upsertNav 锁序保持一致）
    await runner.query('SELECT id FROM accounts WHERE id = $1 FOR UPDATE', [acctId]);
    const qLockRes = await runner.query(
      `SELECT account_id, quarantined,
              updated_at::text AS updated_at_token,
              quarantined_at::text AS quarantined_at_token
         FROM ops.nav_reconcile_quarantine
        WHERE account_id = $1
        FOR UPDATE`,
      [acctId],
    );
    const lockedQ = qLockRes && qLockRes.rows && qLockRes.rows[0];
    if (!lockedQ || lockedQ.quarantined !== true) {
      return { cleared: false, reason: 'quarantine_cas_conflict' };
    }
    if (expectedUpdatedAtToken && String(lockedQ.updated_at_token) !== String(expectedUpdatedAtToken)) {
      return { cleared: false, reason: 'quarantine_cas_conflict' };
    }
    if (expectedQuarantinedAtToken && String(lockedQ.quarantined_at_token) !== String(expectedQuarantinedAtToken)) {
      return { cleared: false, reason: 'quarantine_cas_conflict' };
    }
    // 2. 按固定顺序对全部影响核对结果的输入行及目标日分区加 FOR SHARE，
    //    确保 saveDailyPrices / cash_flows / trades / fx_rates / publishDatasetPartition 等正常写入口
    //    无法在核对复核之后、解除隔离提交之前插入并发变更（严格可串行化提交顺序）。
    const endDate = normalizeDate(targetDate);
    await runner.query(
      `SELECT nav_date FROM nav_history
        WHERE username = $1 AND account_name = $2
          AND ($3::date IS NULL OR nav_date <= $3::date)
        FOR SHARE`,
      [String(username || ''), String(accountName || ''), endDate],
    );
    await runner.query(
      `SELECT price_date, code, market FROM daily_prices
        WHERE username = $1 AND account_name = $2
          AND ($3::date IS NULL OR price_date <= $3::date)
        FOR SHARE`,
      [String(username || ''), String(accountName || ''), endDate],
    );
    await runner.query(
      `SELECT id FROM cash_flows
        WHERE username = $1 AND account_name = $2
          AND ($3::date IS NULL OR date <= $3::date)
        FOR SHARE`,
      [String(username || ''), String(accountName || ''), endDate],
    );
    await runner.query(
      `SELECT id FROM trades
        WHERE username = $1 AND account_name = $2
          AND ($3::date IS NULL OR COALESCE(trade_date_d, date::date) <= $3::date)
        FOR SHARE`,
      [String(username || ''), String(accountName || ''), endDate],
    );
    await runner.query(
      `SELECT snapshot_id FROM nav_position_snapshots
        WHERE username = $1 AND account_name = $2
          AND ($3::date IS NULL OR snapshot_date <= $3::date)
        FOR SHARE`,
      [String(username || ''), String(accountName || ''), endDate],
    );
    // 对共享汇率表加 SHARE 表锁：既不阻塞其他只读查询，又能拦截并发新增（INSERT）/修改/删除汇率行
    await runner.query('LOCK TABLE market.fx_rates IN SHARE MODE');
    // F-09：锁定 nav_snapshot 分区必须使用注册表登记作用域（GLOBAL），与读/校验严格一致。
    if (endDate) {
      const { DATASET_PARTITION_REGISTRY } = require('../services/datasetPartitionRegistry');
      const scopeKey = (DATASET_PARTITION_REGISTRY && DATASET_PARTITION_REGISTRY.nav_snapshot && DATASET_PARTITION_REGISTRY.nav_snapshot.scopeKey) || 'GLOBAL';
      await runner.query(
        `SELECT partition_key FROM ops.dataset_partitions
          WHERE dataset_code = 'nav_snapshot' AND scope_key = $2 AND partition_key = $1::date
          FOR SHARE`,
        [endDate, scopeKey],
      );
    }
    // 3. 在锁内复核全量输入摘要，确保从比较开始至解除提交期间没有任何业务数据变更
    const txDigest = await readAccountNavDigest(username, accountName, targetDate, runner);
    if (!txDigest || txDigest !== expectedDigest) {
      return { cleared: false, reason: 'input_changed_during_reconcile' };
    }
    // 4. 在锁内复核目标日分区仍然 published + 非过期 + passed
    if (typeof checkPartitionFn === 'function') {
      const partOk = await checkPartitionFn(runner);
      if (!partOk) {
        return { cleared: false, reason: 'partition_not_passed' };
      }
    }
    // 5. 条件解除隔离并事务内回读确认
    const clearedRow = await clearAccountQuarantine(acctId, {
      ...diagnostics,
      expectedUpdatedAtToken: lockedQ.updated_at_token,
      expectedQuarantinedAtToken: lockedQ.quarantined_at_token,
    }, runner);
    if (!clearedRow) {
      return { cleared: false, reason: 'quarantine_cas_conflict' };
    }
    const stillQuarantined = await isAccountQuarantined(acctId, runner);
    if (stillQuarantined !== false) {
      return { cleared: false, reason: 'clear_readback_failed', writeError: '解除隔离回读未生效' };
    }
    return { cleared: true, row: clearedRow };
  });
}

async function readReconcileState(runDate, executor = pool) {
  const day = normalizeDate(runDate);
  if (!day) return null;
  const run = queryOf(executor);
  const result = await run(
    `SELECT to_char(run_date, 'YYYY-MM-DD') AS run_date, status, last_account_id,
            checked_count, mismatch_count, mismatch_accounts, diagnostics, updated_at
       FROM ops.nav_reconcile_state
      WHERE run_date = $1::date
      LIMIT 1`,
    [day],
  );
  return result && result.rows ? (result.rows[0] || null) : null;
}

async function upsertReconcileState({
  runDate,
  status,
  lastAccountId = null,
  checkedCount = 0,
  mismatchCount = 0,
  mismatchAccounts = [],
  diagnostics = {},
}, executor = pool) {
  const day = normalizeDate(runDate);
  if (!day) return null;
  const run = queryOf(executor);
  const result = await run(
    `INSERT INTO ops.nav_reconcile_state
       (run_date, status, last_account_id, checked_count, mismatch_count, mismatch_accounts, diagnostics, updated_at)
     VALUES ($1::date, $2, $3, $4, $5, $6::jsonb, $7::jsonb, now())
     ON CONFLICT (run_date) DO UPDATE SET
       status = EXCLUDED.status,
       last_account_id = EXCLUDED.last_account_id,
       checked_count = EXCLUDED.checked_count,
       mismatch_count = EXCLUDED.mismatch_count,
       mismatch_accounts = EXCLUDED.mismatch_accounts,
       diagnostics = EXCLUDED.diagnostics,
       updated_at = now()
     RETURNING to_char(run_date, 'YYYY-MM-DD') AS run_date, status, last_account_id, checked_count, mismatch_count`,
    [
      day,
      String(status || 'running'),
      lastAccountId ? String(lastAccountId) : null,
      Math.max(0, Number(checkedCount) || 0),
      Math.max(0, Number(mismatchCount) || 0),
      JSON.stringify(Array.isArray(mismatchAccounts) ? mismatchAccounts : []),
      JSON.stringify(diagnostics && typeof diagnostics === 'object' ? diagnostics : {}),
    ],
  );
  return result && result.rows ? (result.rows[0] || null) : null;
}

// 按账户名安全入队（仓储层承接 accounts 查询与 SAVEPOINT 容错，避免服务层直接写 SQL）
async function enqueueEarliestReplayByAccountName({
  username,
  accountName,
  earliestDate,
  anchorDate = null,
  reason = 'mutation',
}, client = pool) {
  const day = normalizeDate(earliestDate);
  if (!day || !username || !accountName) return null;
  const isClient = client && client !== pool && typeof client.query === 'function';
  if (isClient) {
    try {
      await client.query('SAVEPOINT nav_replay_enqueue_by_name');
      const { rows } = await client.query(
        'SELECT id FROM accounts WHERE username=$1 AND account_name=$2 LIMIT 1',
        [String(username), String(accountName)],
      );
      const accountId = rows && rows[0] ? rows[0].id : null;
      const queued = accountId
        ? await enqueueEarliestReplay({ accountId, username, accountName, earliestDate: day, anchorDate, reason }, client)
        : null;
      await client.query('RELEASE SAVEPOINT nav_replay_enqueue_by_name');
      return queued;
    } catch (_) {
      await client.query('ROLLBACK TO SAVEPOINT nav_replay_enqueue_by_name').catch(() => {});
      return null;
    }
  }
  const { rows } = await pool.query(
    'SELECT id FROM accounts WHERE username=$1 AND account_name=$2 LIMIT 1',
    [String(username), String(accountName)],
  );
  const accountId = rows && rows[0] ? rows[0].id : null;
  if (!accountId) return null;
  return enqueueEarliestReplay({ accountId, username, accountName, earliestDate: day, anchorDate, reason }, pool);
}

// 历史港币汇率更正时，将所有持有港股仓位或港股交易的账户合并入队（按最早影响日 LEAST 收口）
async function enqueueHistoricalFxReplay(rateDate, reason = 'fx_rate_correction', executor = pool) {
  const day = normalizeDate(rateDate);
  if (!day) return [];
  const run = queryOf(executor);
  const { rows } = await run(
    `SELECT DISTINCT a.id, a.username, a.account_name
       FROM accounts a
      WHERE EXISTS (
              SELECT 1 FROM positions p
               WHERE p.username = a.username AND p.account_name = a.account_name
                 AND (p.subtype = '港股' OR p.market = 'HK' OR p.market = '港股')
            )
         OR EXISTS (
              SELECT 1 FROM trades t
               WHERE t.username = a.username AND t.account_name = a.account_name
                 AND (t.subtype = '港股' OR t.market = 'HK' OR t.market = '港股')
            )`,
  );
  const enqueued = [];
  for (const row of (rows || [])) {
    if (!row || !row.id) continue;
    const item = await enqueueEarliestReplay({
      accountId: row.id,
      username: row.username,
      accountName: row.account_name,
      earliestDate: day,
      reason,
    }, executor);
    if (item) enqueued.push(item);
  }
  return enqueued;
}

module.exports = {
  enqueueEarliestReplay,
  enqueueEarliestReplayByAccountName,
  enqueueHistoricalFxReplay,
  readReplayQueueEntry,
  listPendingReplayQueue,
  updateReplayProgress,
  countUnfinishedReplayQueue,
  isAccountQuarantined,
  readQuarantineRecord,
  readAccountNavDigest,
  setAccountQuarantine,
  clearAccountQuarantine,
  clearAccountQuarantineIfUnchanged,
  readReconcileState,
  upsertReconcileState,
};

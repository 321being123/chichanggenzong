// 账户级业务表的唯一来源。
//
// 2026-10-26 线上事故：账户改名只覆盖 7 张表，漏了 nav_position_snapshots / nav_import_batches，
// 导致导入持仓锚点按新名查不到，净值投影链从改名前一日断开，nav_snapshot 连续失败并触发后台告警。
// 2026-12-12 全站整改（Item 01 / 15）：
//   1) 为账户表清单增加操作语义（rename / delete / audit / retainOnDelete）；
//   2) 显式纳管核准的 event.stock_swap_settlements（支持改名与自检，删除默认留存审计记录不静默级联清除）；
//   3) 提供独立于写入路径的全库元数据审计 auditAccountScopedTables()，核对空 account_id、失配与同名多 ID。
const ACCOUNT_SCOPED_TABLES = [
  'positions',
  'trades',
  'nav_history',
  'cash_flows',
  'daily_prices',
  'index_history',
  'account_data',
  'index_baseline_settled',
  'nav_position_snapshots',
  'nav_import_batches',
  'analytics.graham_strategy_settings',
  'analytics.market_cycle_strategy_settings',
  'event.stock_swap_settlements',
  'ops.nav_replay_queue',
  'ops.nav_reconcile_quarantine',
];

// 核准纳入账户生命周期管理的非 public/analytics schema 白名单表（仅白名单表参与，不放开整个 schema）。
const APPROVED_EVENT_ACCOUNT_TABLES = [
  'event.stock_swap_settlements',
  'ops.nav_replay_queue',
  'ops.nav_reconcile_quarantine',
];

// 各表默认操作策略；未单列时 public/analytics 业务表允许 rename/delete/audit，不留存。
const TABLE_OPERATION_POLICIES = {
  'event.stock_swap_settlements': {
    rename: true,
    delete: false,
    audit: true,
    retainOnDelete: true,
  },
  'ops.nav_replay_queue': {
    rename: true,
    delete: true,
    audit: true,
    retainOnDelete: false,
  },
  'ops.nav_reconcile_quarantine': {
    rename: true,
    delete: false,
    audit: true,
    retainOnDelete: true,
  },
};

// 账户元数据表：改名是重命名、删除是删行，结构与其他业务表不同，由调用方单独处理。
const ACCOUNT_METADATA_TABLE = 'accounts';

// 归档备份表（*_backup_YYYYMMDD）是历史快照，不参与运行时账户改名/删除。
const ARCHIVED_BACKUP_TABLE = String.raw`_backup_[0-9]{8}$`;

// 非账户归属但恰好包含 account_name / account_id 列的只读/快照/审计白名单表（供独立元数据审计排除误报）。
const AUDIT_EXEMPT_TABLES = new Set([
  'public.accounts',
  'public.holdings_review_requests',
  'public.holdings_review_items',
  'public.position_benchmark_snapshots',
]);

function policyForTable(qualifiedName) {
  const custom = TABLE_OPERATION_POLICIES[qualifiedName];
  if (custom) {
    return {
      allowRename: custom.rename === true,
      allowDelete: custom.delete === true,
      allowAudit: custom.audit !== false,
      retainOnDelete: custom.retainOnDelete === true,
    };
  }
  return {
    allowRename: true,
    allowDelete: true,
    allowAudit: true,
    retainOnDelete: false,
  };
}

// 动态发现所有账户级业务表（带 account_name 列的基础表）。
// 只认 public/analytics 及核准的 event 白名单表，排除 accounts 元数据表与归档备份表；
// 表名来自 information_schema，不接受外部输入。
// options.operation: 'all' (默认) | 'rename' | 'delete' | 'audit'
async function listAccountScopedTables(executor, options = {}) {
  const runner = typeof executor === 'function' ? executor : executor.query.bind(executor);
  const operation = String((options && options.operation) || 'all').toLowerCase();
  const { rows } = await runner(
    `SELECT c.table_schema AS schema_name,
            c.table_schema || '.' || c.table_name AS qualified,
            EXISTS (
              SELECT 1 FROM information_schema.columns a
               WHERE a.table_schema = c.table_schema
                 AND a.table_name = c.table_name
                 AND a.column_name = 'account_id'
            ) AS has_account_id
       FROM information_schema.columns c
       JOIN information_schema.tables t
         ON t.table_schema = c.table_schema
        AND t.table_name = c.table_name
        AND t.table_type = 'BASE TABLE'
      WHERE c.column_name = 'account_name'
        AND (
          c.table_schema IN ('public', 'analytics')
          OR (c.table_schema || '.' || c.table_name) = ANY($3::text[])
        )
        AND c.table_name !~ $1
        AND NOT (c.table_schema = 'public' AND c.table_name = $2)
      ORDER BY 1, 2`,
    [ARCHIVED_BACKUP_TABLE, ACCOUNT_METADATA_TABLE, APPROVED_EVENT_ACCOUNT_TABLES]
  );
  const mapped = rows.map(row => {
    const policy = policyForTable(row.qualified);
    return {
      table: row.qualified,
      schema: row.schema_name,
      hasAccountId: row.has_account_id === true,
      ...policy,
    };
  });
  if (operation === 'rename') return mapped.filter(item => item.allowRename);
  if (operation === 'delete') return mapped.filter(item => item.allowDelete);
  if (operation === 'audit') return mapped.filter(item => item.allowAudit);
  return mapped;
}

// 校验旧账户名在所有账户级表里是否还有残留（改名后的运行期自检）。
// 若传入 options.accountId，仅核查归属于该 accountId 或 account_id 为空的历史行，
// 避免把其他 account_id 的同名遗留行误报为当前改名未迁完（但仍可通过 foreignConflicts 另行暴露）。
async function findAccountNameLeftovers(executor, username, accountName, options = {}) {
  const runner = typeof executor === 'function' ? executor : executor.query.bind(executor);
  const tables = await listAccountScopedTables(runner, { operation: 'audit' });
  const accountId = options && options.accountId ? String(options.accountId) : null;
  const leftovers = [];
  for (const { table, hasAccountId } of tables) {
    const { rows } = accountId && hasAccountId
      ? await runner(
        `SELECT count(*)::int AS c FROM ${table}
          WHERE username = $1 AND account_name = $2
            AND (account_id IS NULL OR account_id = $3)`,
        [username, accountName, accountId]
      )
      : await runner(
        `SELECT count(*)::int AS c FROM ${table} WHERE username = $1 AND account_name = $2`,
        [username, accountName]
      );
    const count = Number(rows[0] && rows[0].c) || 0;
    if (count > 0) leftovers.push({ table, count });
  }
  return leftovers;
}

// 独立于写入过滤条件的元数据全库审计（Item 15）：
// 扫描所有非系统 schema 下包含 account_name 或 account_id 的基础表，与操作清单做差集，
// 并统计每张账户表的空 account_id、account_id 与 accounts 失配及同名多 ID 数量。
async function auditAccountScopedTables(executor) {
  const runner = typeof executor === 'function' ? executor : executor.query.bind(executor);
  const { rows: metaRows } = await runner(
    `SELECT t.table_schema AS schema_name,
            t.table_name,
            t.table_schema || '.' || t.table_name AS qualified,
            BOOL_OR(c.column_name = 'account_name') AS has_account_name,
            BOOL_OR(c.column_name = 'account_id') AS has_account_id,
            BOOL_OR(c.column_name = 'username') AS has_username
       FROM information_schema.tables t
       JOIN information_schema.columns c
         ON c.table_schema = t.table_schema
        AND c.table_name = t.table_name
      WHERE t.table_type = 'BASE TABLE'
        AND t.table_schema NOT IN ('pg_catalog', 'information_schema')
        AND c.column_name IN ('account_name', 'account_id', 'username')
        AND t.table_name !~ $1
      GROUP BY t.table_schema, t.table_name
      HAVING BOOL_OR(c.column_name = 'account_name') OR BOOL_OR(c.column_name = 'account_id')
      ORDER BY 3`,
    [ARCHIVED_BACKUP_TABLE]
  );

  const registeredSet = new Set(
    ACCOUNT_SCOPED_TABLES.map(name => (name.includes('.') ? name : `public.${name}`))
  );

  const tables = [];
  const uncoveredTables = [];
  for (const row of metaRows) {
    const q = row.qualified;
    const isExempt = AUDIT_EXEMPT_TABLES.has(q);
    const isRegistered = registeredSet.has(q);
    const policy = isRegistered ? policyForTable(q) : null;
    if (!isRegistered && !isExempt && row.has_account_name && row.has_username) {
      uncoveredTables.push(q);
    }

    const entry = {
      table: q,
      schema: row.schema_name,
      hasAccountName: row.has_account_name === true,
      hasAccountId: row.has_account_id === true,
      hasUsername: row.has_username === true,
      registered: isRegistered,
      exempt: isExempt,
      policy,
      nullAccountIdCount: null,
      mismatchedAccountIdCount: null,
      sameNameMultiIdCount: null,
      orphanCount: null,
    };

    if (isRegistered && row.has_account_name && row.has_username && row.has_account_id) {
      const { rows: stats } = await runner(
        `SELECT
           COUNT(*) FILTER (WHERE t.account_id IS NULL)::int AS null_id_count,
           COUNT(*) FILTER (
             WHERE t.account_id IS NOT NULL
               AND EXISTS (
                 SELECT 1 FROM public.accounts a
                  WHERE a.id = t.account_id
                    AND (a.username <> t.username OR a.account_name <> t.account_name)
               )
           )::int AS mismatched_id_count,
           COUNT(*) FILTER (
             WHERE t.account_id IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = t.account_id)
           )::int AS orphan_id_count
         FROM ${q} t`
      );
      const { rows: multiRows } = await runner(
        `SELECT COUNT(*)::int AS multi_count
           FROM (
             SELECT username, account_name
               FROM ${q}
              WHERE account_id IS NOT NULL
              GROUP BY username, account_name
             HAVING COUNT(DISTINCT account_id) > 1
           ) s`
      );
      entry.nullAccountIdCount = Number(stats[0] && stats[0].null_id_count) || 0;
      entry.mismatchedAccountIdCount = Number(stats[0] && stats[0].mismatched_id_count) || 0;
      entry.orphanCount = Number(stats[0] && stats[0].orphan_id_count) || 0;
      entry.sameNameMultiIdCount = Number(multiRows[0] && multiRows[0].multi_count) || 0;
    }

    tables.push(entry);
  }

  return {
    auditedAt: new Date().toISOString(),
    registeredTables: Array.from(registeredSet).sort(),
    uncoveredTables,
    tables,
  };
}

module.exports = {
  ACCOUNT_SCOPED_TABLES,
  APPROVED_EVENT_ACCOUNT_TABLES,
  TABLE_OPERATION_POLICIES,
  ACCOUNT_METADATA_TABLE,
  ARCHIVED_BACKUP_TABLE,
  policyForTable,
  listAccountScopedTables,
  findAccountNameLeftovers,
  auditAccountScopedTables,
};

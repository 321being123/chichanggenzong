// 选股输入版本保护（2027-01-02 第三轮验收 F-01）
// 并发撤回行情分区/删除日线/改估值时，选股计算可能拿着旧版本输入发布，或计算中被改写后仍发布。
// 解决：在输入表上挂语句级触发器，任何写入都在同一事务里递增 ops.selection_input_versions 的版本；
// 选股在开始计算时记录版本、提交前在锁定版本行的前提下复核版本与就绪状态，版本变化即回滚/判未就绪。
// 用触发器而不是逐个改写入方，是因为写入路径多（日终同步、回填、测试与运维 SQL），漏一处就重新打开漏洞。
async function migration266SelectionInputVersion(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ops.selection_input_versions (
      scope TEXT PRIMARY KEY,
      version BIGINT NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    INSERT INTO ops.selection_input_versions(scope, version) VALUES ('CN', 0), ('HK', 0), ('ALL', 0)
      ON CONFLICT (scope) DO NOTHING;

    CREATE OR REPLACE FUNCTION ops.bump_selection_input_version_by_instruments_new() RETURNS trigger AS $$
    BEGIN
      INSERT INTO ops.selection_input_versions(scope, version, updated_at)
      SELECT s.scope, 1, now() FROM (
        SELECT DISTINCT COALESCE(i.market, 'ALL') AS scope
          FROM changed c LEFT JOIN core.instruments i ON i.instrument_id = c.instrument_id
      ) s
      ON CONFLICT (scope) DO UPDATE
        SET version = ops.selection_input_versions.version + 1, updated_at = now();
      RETURN NULL;
    END $$ LANGUAGE plpgsql;

    CREATE OR REPLACE FUNCTION ops.bump_selection_input_version_by_instruments_old() RETURNS trigger AS $$
    BEGIN
      INSERT INTO ops.selection_input_versions(scope, version, updated_at)
      SELECT s.scope, 1, now() FROM (
        SELECT DISTINCT COALESCE(i.market, 'ALL') AS scope
          FROM old_changed c LEFT JOIN core.instruments i ON i.instrument_id = c.instrument_id
      ) s
      ON CONFLICT (scope) DO UPDATE
        SET version = ops.selection_input_versions.version + 1, updated_at = now();
      RETURN NULL;
    END $$ LANGUAGE plpgsql;

    CREATE OR REPLACE FUNCTION ops.bump_selection_input_version_scopes_new() RETURNS trigger AS $$
    BEGIN
      INSERT INTO ops.selection_input_versions(scope, version, updated_at)
      SELECT s.scope, 1, now() FROM (
        SELECT DISTINCT COALESCE(NULLIF(c.scope_key, ''), 'ALL') AS scope
          FROM changed c WHERE c.dataset_code NOT LIKE 'stock_selection%'
      ) s
      ON CONFLICT (scope) DO UPDATE
        SET version = ops.selection_input_versions.version + 1, updated_at = now();
      RETURN NULL;
    END $$ LANGUAGE plpgsql;

    CREATE OR REPLACE FUNCTION ops.bump_selection_input_version_scopes_old() RETURNS trigger AS $$
    BEGIN
      INSERT INTO ops.selection_input_versions(scope, version, updated_at)
      SELECT s.scope, 1, now() FROM (
        SELECT DISTINCT COALESCE(NULLIF(c.scope_key, ''), 'ALL') AS scope
          FROM old_changed c WHERE c.dataset_code NOT LIKE 'stock_selection%'
      ) s
      ON CONFLICT (scope) DO UPDATE
        SET version = ops.selection_input_versions.version + 1, updated_at = now();
      RETURN NULL;
    END $$ LANGUAGE plpgsql;
  `);
  for (const table of ['market.daily_bars', 'market.daily_valuations', 'market.stock_suspend_calendar']) {
    const tag = table.replace(/\./g, '_');
    await pool.query(`DROP TRIGGER IF EXISTS trg_sel_input_ins_${tag} ON ${table}`);
    await pool.query(`DROP TRIGGER IF EXISTS trg_sel_input_upd_${tag} ON ${table}`);
    await pool.query(`DROP TRIGGER IF EXISTS trg_sel_input_del_${tag} ON ${table}`);
    await pool.query(`CREATE TRIGGER trg_sel_input_ins_${tag} AFTER INSERT ON ${table}
      REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
      EXECUTE FUNCTION ops.bump_selection_input_version_by_instruments_new()`);
    await pool.query(`CREATE TRIGGER trg_sel_input_upd_${tag} AFTER UPDATE ON ${table}
      REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
      EXECUTE FUNCTION ops.bump_selection_input_version_by_instruments_new()`);
    await pool.query(`CREATE TRIGGER trg_sel_input_del_${tag} AFTER DELETE ON ${table}
      REFERENCING OLD TABLE AS old_changed FOR EACH STATEMENT
      EXECUTE FUNCTION ops.bump_selection_input_version_by_instruments_old()`);
  }
  await pool.query('DROP TRIGGER IF EXISTS trg_sel_input_ins_partitions ON ops.dataset_partitions');
  await pool.query('DROP TRIGGER IF EXISTS trg_sel_input_upd_partitions ON ops.dataset_partitions');
  await pool.query('DROP TRIGGER IF EXISTS trg_sel_input_del_partitions ON ops.dataset_partitions');
  await pool.query(`CREATE TRIGGER trg_sel_input_ins_partitions AFTER INSERT ON ops.dataset_partitions
    REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
    EXECUTE FUNCTION ops.bump_selection_input_version_scopes_new()`);
  await pool.query(`CREATE TRIGGER trg_sel_input_upd_partitions AFTER UPDATE ON ops.dataset_partitions
    REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
    EXECUTE FUNCTION ops.bump_selection_input_version_scopes_new()`);
  await pool.query(`CREATE TRIGGER trg_sel_input_del_partitions AFTER DELETE ON ops.dataset_partitions
    REFERENCING OLD TABLE AS old_changed FOR EACH STATEMENT
    EXECUTE FUNCTION ops.bump_selection_input_version_scopes_old()`);
}

module.exports = { migration266SelectionInputVersion };

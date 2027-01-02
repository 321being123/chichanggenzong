// 选股按交易日输入版本（2027-01-02 第四轮验收 F-01：实时缓存命中与预热续期）
// 迁移 266 的全局版本会因任意日期写入而变，无法直接判定「某个目标日的缓存是否仍有效」
// （晚于目标日的分区入库不应让历史日期缓存失效）。这里按（市场, 交易日）记录版本：
// 写入某交易日输入时递增该日版本；读取目标日版本时聚合 <= 目标日的全部版本，
// 目标日及其历史窗口被改写会改变 token，而更晚日期的写入不影响历史日期缓存。
async function migration267SelectionInputDateVersion(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ops.selection_input_date_versions (
      scope TEXT NOT NULL,
      trade_date DATE NOT NULL,
      version BIGINT NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (scope, trade_date)
    );
    CREATE INDEX IF NOT EXISTS idx_selection_input_date_versions_lookup
      ON ops.selection_input_date_versions(scope, trade_date);

    CREATE OR REPLACE FUNCTION ops.bump_selection_date_version_by_instruments_new() RETURNS trigger AS $$
    BEGIN
      INSERT INTO ops.selection_input_date_versions(scope, trade_date, version, updated_at)
      SELECT s.scope, s.trade_date, 1, now() FROM (
        SELECT DISTINCT COALESCE(NULLIF(i.market, ''), 'ALL') AS scope, c.trade_date
          FROM changed c LEFT JOIN core.instruments i ON i.instrument_id = c.instrument_id
         WHERE c.trade_date IS NOT NULL
      ) s
      ON CONFLICT (scope, trade_date) DO UPDATE
        SET version = ops.selection_input_date_versions.version + 1, updated_at = now();
      RETURN NULL;
    END $$ LANGUAGE plpgsql;

    CREATE OR REPLACE FUNCTION ops.bump_selection_date_version_by_instruments_old() RETURNS trigger AS $$
    BEGIN
      INSERT INTO ops.selection_input_date_versions(scope, trade_date, version, updated_at)
      SELECT s.scope, s.trade_date, 1, now() FROM (
        SELECT DISTINCT COALESCE(NULLIF(i.market, ''), 'ALL') AS scope, c.trade_date
          FROM old_changed c LEFT JOIN core.instruments i ON i.instrument_id = c.instrument_id
         WHERE c.trade_date IS NOT NULL
      ) s
      ON CONFLICT (scope, trade_date) DO UPDATE
        SET version = ops.selection_input_date_versions.version + 1, updated_at = now();
      RETURN NULL;
    END $$ LANGUAGE plpgsql;

    CREATE OR REPLACE FUNCTION ops.bump_selection_date_version_scopes_new() RETURNS trigger AS $$
    BEGIN
      INSERT INTO ops.selection_input_date_versions(scope, trade_date, version, updated_at)
      SELECT s.scope, s.trade_date, 1, now() FROM (
        SELECT DISTINCT CASE WHEN c.scope_key IN ('CN', 'HK') THEN c.scope_key ELSE 'ALL' END AS scope,
               c.partition_key AS trade_date
          FROM changed c
         WHERE c.dataset_code NOT LIKE 'stock_selection%'
           AND c.partition_key IS NOT NULL
      ) s
      ON CONFLICT (scope, trade_date) DO UPDATE
        SET version = ops.selection_input_date_versions.version + 1, updated_at = now();
      RETURN NULL;
    END $$ LANGUAGE plpgsql;

    CREATE OR REPLACE FUNCTION ops.bump_selection_date_version_scopes_old() RETURNS trigger AS $$
    BEGIN
      INSERT INTO ops.selection_input_date_versions(scope, trade_date, version, updated_at)
      SELECT s.scope, s.trade_date, 1, now() FROM (
        SELECT DISTINCT CASE WHEN c.scope_key IN ('CN', 'HK') THEN c.scope_key ELSE 'ALL' END AS scope,
               c.partition_key AS trade_date
          FROM old_changed c
         WHERE c.dataset_code NOT LIKE 'stock_selection%'
           AND c.partition_key IS NOT NULL
      ) s
      ON CONFLICT (scope, trade_date) DO UPDATE
        SET version = ops.selection_input_date_versions.version + 1, updated_at = now();
      RETURN NULL;
    END $$ LANGUAGE plpgsql;
  `);
  for (const table of ['market.daily_bars', 'market.daily_valuations', 'market.stock_suspend_calendar']) {
    const tag = table.replace(/\./g, '_');
    await pool.query(`DROP TRIGGER IF EXISTS trg_sel_input_date_ins_${tag} ON ${table}`);
    await pool.query(`DROP TRIGGER IF EXISTS trg_sel_input_date_upd_${tag} ON ${table}`);
    await pool.query(`DROP TRIGGER IF EXISTS trg_sel_input_date_del_${tag} ON ${table}`);
    await pool.query(`CREATE TRIGGER trg_sel_input_date_ins_${tag} AFTER INSERT ON ${table}
      REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
      EXECUTE FUNCTION ops.bump_selection_date_version_by_instruments_new()`);
    await pool.query(`CREATE TRIGGER trg_sel_input_date_upd_${tag} AFTER UPDATE ON ${table}
      REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
      EXECUTE FUNCTION ops.bump_selection_date_version_by_instruments_new()`);
    await pool.query(`CREATE TRIGGER trg_sel_input_date_del_${tag} AFTER DELETE ON ${table}
      REFERENCING OLD TABLE AS old_changed FOR EACH STATEMENT
      EXECUTE FUNCTION ops.bump_selection_date_version_by_instruments_old()`);
  }
  await pool.query('DROP TRIGGER IF EXISTS trg_sel_input_date_ins_partitions ON ops.dataset_partitions');
  await pool.query('DROP TRIGGER IF EXISTS trg_sel_input_date_upd_partitions ON ops.dataset_partitions');
  await pool.query('DROP TRIGGER IF EXISTS trg_sel_input_date_del_partitions ON ops.dataset_partitions');
  await pool.query(`CREATE TRIGGER trg_sel_input_date_ins_partitions AFTER INSERT ON ops.dataset_partitions
    REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
    EXECUTE FUNCTION ops.bump_selection_date_version_scopes_new()`);
  await pool.query(`CREATE TRIGGER trg_sel_input_date_upd_partitions AFTER UPDATE ON ops.dataset_partitions
    REFERENCING NEW TABLE AS changed FOR EACH STATEMENT
    EXECUTE FUNCTION ops.bump_selection_date_version_scopes_new()`);
  await pool.query(`CREATE TRIGGER trg_sel_input_date_del_partitions AFTER DELETE ON ops.dataset_partitions
    REFERENCING OLD TABLE AS old_changed FOR EACH STATEMENT
    EXECUTE FUNCTION ops.bump_selection_date_version_scopes_old()`);
}

module.exports = { migration267SelectionInputDateVersion };

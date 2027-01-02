// 选股输入版本 UPDATE 归属补齐（2027-01-02 第五轮验收 F-01 / A-02g）
// 迁移 266/267 的 UPDATE 触发器只记录「更新后的归属」（NEW），把行的交易日期或证券（市场归属）
// 改掉时，旧归属对应的版本没有推进，旧日期的缓存与正式发布校验仍以为数据没变。
// 修复：UPDATE 触发器同时引用 OLD/NEW 两张 transition 表，把 OLD 与 NEW 涉及的
// （市场, 交易日）去重后，在同一事务内推进版本；INSERT/DELETE 沿用原函数不动。
async function migration268SelectionInputVersionUpdateScope(pool) {
  await pool.query(`
    CREATE OR REPLACE FUNCTION ops.bump_selection_input_version_by_instruments_update() RETURNS trigger AS $$
    BEGIN
      INSERT INTO ops.selection_input_versions(scope, version, updated_at)
      SELECT s.scope, 1, now() FROM (
        SELECT DISTINCT COALESCE(i.market, 'ALL') AS scope
          FROM (
            SELECT instrument_id FROM old_changed
            UNION
            SELECT instrument_id FROM changed
          ) c
          LEFT JOIN core.instruments i ON i.instrument_id = c.instrument_id
      ) s
      ON CONFLICT (scope) DO UPDATE
        SET version = ops.selection_input_versions.version + 1, updated_at = now();
      RETURN NULL;
    END $$ LANGUAGE plpgsql;

    CREATE OR REPLACE FUNCTION ops.bump_selection_input_version_scopes_update() RETURNS trigger AS $$
    BEGIN
      INSERT INTO ops.selection_input_versions(scope, version, updated_at)
      SELECT s.scope, 1, now() FROM (
        SELECT DISTINCT COALESCE(NULLIF(c.scope_key, ''), 'ALL') AS scope
          FROM (
            SELECT scope_key, dataset_code FROM old_changed
            UNION
            SELECT scope_key, dataset_code FROM changed
          ) c
         WHERE c.dataset_code NOT LIKE 'stock_selection%'
      ) s
      ON CONFLICT (scope) DO UPDATE
        SET version = ops.selection_input_versions.version + 1, updated_at = now();
      RETURN NULL;
    END $$ LANGUAGE plpgsql;

    CREATE OR REPLACE FUNCTION ops.bump_selection_date_version_by_instruments_update() RETURNS trigger AS $$
    BEGIN
      INSERT INTO ops.selection_input_date_versions(scope, trade_date, version, updated_at)
      SELECT s.scope, s.trade_date, 1, now() FROM (
        SELECT DISTINCT COALESCE(NULLIF(i.market, ''), 'ALL') AS scope, c.trade_date
          FROM (
            SELECT instrument_id, trade_date FROM old_changed
            UNION
            SELECT instrument_id, trade_date FROM changed
          ) c
          LEFT JOIN core.instruments i ON i.instrument_id = c.instrument_id
         WHERE c.trade_date IS NOT NULL
      ) s
      ON CONFLICT (scope, trade_date) DO UPDATE
        SET version = ops.selection_input_date_versions.version + 1, updated_at = now();
      RETURN NULL;
    END $$ LANGUAGE plpgsql;

    CREATE OR REPLACE FUNCTION ops.bump_selection_date_version_scopes_update() RETURNS trigger AS $$
    BEGIN
      INSERT INTO ops.selection_input_date_versions(scope, trade_date, version, updated_at)
      SELECT s.scope, s.trade_date, 1, now() FROM (
        SELECT DISTINCT CASE WHEN c.scope_key IN ('CN', 'HK') THEN c.scope_key ELSE 'ALL' END AS scope,
               c.partition_key AS trade_date
          FROM (
            SELECT scope_key, partition_key, dataset_code FROM old_changed
            UNION
            SELECT scope_key, partition_key, dataset_code FROM changed
          ) c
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
    await pool.query(`DROP TRIGGER IF EXISTS trg_sel_input_upd_${tag} ON ${table}`);
    await pool.query(`CREATE TRIGGER trg_sel_input_upd_${tag} AFTER UPDATE ON ${table}
      REFERENCING OLD TABLE AS old_changed NEW TABLE AS changed FOR EACH STATEMENT
      EXECUTE FUNCTION ops.bump_selection_input_version_by_instruments_update()`);
    await pool.query(`DROP TRIGGER IF EXISTS trg_sel_input_date_upd_${tag} ON ${table}`);
    await pool.query(`CREATE TRIGGER trg_sel_input_date_upd_${tag} AFTER UPDATE ON ${table}
      REFERENCING OLD TABLE AS old_changed NEW TABLE AS changed FOR EACH STATEMENT
      EXECUTE FUNCTION ops.bump_selection_date_version_by_instruments_update()`);
  }
  await pool.query('DROP TRIGGER IF EXISTS trg_sel_input_upd_partitions ON ops.dataset_partitions');
  await pool.query(`CREATE TRIGGER trg_sel_input_upd_partitions AFTER UPDATE ON ops.dataset_partitions
    REFERENCING OLD TABLE AS old_changed NEW TABLE AS changed FOR EACH STATEMENT
    EXECUTE FUNCTION ops.bump_selection_input_version_scopes_update()`);
  await pool.query('DROP TRIGGER IF EXISTS trg_sel_input_date_upd_partitions ON ops.dataset_partitions');
  await pool.query(`CREATE TRIGGER trg_sel_input_date_upd_partitions AFTER UPDATE ON ops.dataset_partitions
    REFERENCING OLD TABLE AS old_changed NEW TABLE AS changed FOR EACH STATEMENT
    EXECUTE FUNCTION ops.bump_selection_date_version_scopes_update()`);
}

module.exports = { migration268SelectionInputVersionUpdateScope };

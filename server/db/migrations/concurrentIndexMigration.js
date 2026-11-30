'use strict';

function quoteIdentifier(value) {
  if (typeof value !== 'string' || !/^[a-z_][a-z0-9_]{0,62}$/.test(value)) {
    throw new TypeError('并发索引迁移的标识符格式错误');
  }
  return '"' + value + '"';
}

function normalizeIndexSpec(spec) {
  const { schema, table, name, columns, unique = false, nullsNotDistinct = false, whereNotNull, whereTextEquals } = spec || {};
  const qualifiedTable = quoteIdentifier(schema) + '.' + quoteIdentifier(table);
  const qualifiedIndex = quoteIdentifier(schema) + '.' + quoteIdentifier(name);
  if (!Array.isArray(columns) || !columns.length || new Set(columns).size !== columns.length
      || typeof unique !== 'boolean' || typeof nullsNotDistinct !== 'boolean'
      || (nullsNotDistinct && !unique)) {
    throw new TypeError('并发索引迁移的列或唯一性定义错误');
  }
  const keys = columns.map(quoteIdentifier).join(', ');
  const predicates = [];
  if (whereNotNull !== undefined) predicates.push(quoteIdentifier(whereNotNull) + ' IS NOT NULL');
  if (whereTextEquals !== undefined) {
    const { column, value } = whereTextEquals || {};
    if (typeof value !== 'string' || !/^[a-z_][a-z0-9_]{0,62}$/.test(value)) {
      throw new TypeError('并发索引迁移的文本谓词值格式错误');
    }
    predicates.push(quoteIdentifier(column) + " = '" + value + "'::text");
  }
  const create = 'CREATE ' + (unique ? 'UNIQUE ' : '') + 'INDEX CONCURRENTLY '
    + quoteIdentifier(name) + ' ON ' + qualifiedTable + ' (' + keys + ')'
    + (nullsNotDistinct ? ' NULLS NOT DISTINCT' : '')
    + (predicates.length ? ' WHERE ' + predicates.join(' AND ') : '');
  return { schema, table, name, columns, unique, nullsNotDistinct, qualifiedIndex, create, predicates };
}

function matchesPredicate(predicate, expected) {
  if (!expected.length) return predicate === null;
  if (predicate === null) return false;
  const normalize = clause => clause.replace(/["()]/g, '').trim();
  const actual = predicate.split(' AND ').map(normalize).sort();
  return JSON.stringify(actual) === JSON.stringify(expected.map(normalize).sort());
}

async function inspectIndex(client, spec) {
  const { rows } = await client.query(`
    SELECT owner_namespace.nspname AS table_schema, owner.relname AS table_name,
           idx.indisvalid, idx.indisready, idx.indisunique, idx.indnullsnotdistinct,
           access_method.amname,
           pg_catalog.pg_get_expr(idx.indpred,idx.indrelid,true) AS predicate,
           idx.indexprs IS NULL AND idx.indnatts=idx.indnkeyatts
             AND NOT EXISTS (SELECT 1 FROM unnest(idx.indoption) AS flags(value) WHERE value <> 0)
             AND NOT EXISTS (
               SELECT 1 FROM unnest(idx.indclass) AS classes(class_oid)
               LEFT JOIN pg_catalog.pg_opclass opc ON opc.oid=classes.class_oid
               WHERE opc.opcdefault IS DISTINCT FROM true
             )
             AND NOT EXISTS (
               SELECT 1 FROM unnest(idx.indcollation) WITH ORDINALITY AS collations(collation_oid,ordinal)
               JOIN unnest(idx.indkey) WITH ORDINALITY AS keys(attnum,ordinal) USING(ordinal)
               LEFT JOIN pg_catalog.pg_attribute attribute
                 ON attribute.attrelid=owner.oid AND attribute.attnum=keys.attnum
               WHERE collations.collation_oid IS DISTINCT FROM attribute.attcollation
             ) AS plain_keys,
           EXISTS (SELECT 1 FROM pg_catalog.pg_constraint constraint_entry
                   WHERE constraint_entry.conindid=rel.oid) AS has_constraint,
           ARRAY(SELECT attribute.attname::text
                 FROM unnest(idx.indkey) WITH ORDINALITY AS keys(attnum, ordinal)
                 JOIN pg_catalog.pg_attribute attribute ON attribute.attrelid=owner.oid
                                                      AND attribute.attnum=keys.attnum
                 ORDER BY keys.ordinal) AS columns
    FROM pg_catalog.pg_class rel
    JOIN pg_catalog.pg_namespace ns ON ns.oid=rel.relnamespace
    LEFT JOIN pg_catalog.pg_index idx ON idx.indexrelid=rel.oid
    LEFT JOIN pg_catalog.pg_class owner ON owner.oid=idx.indrelid
    LEFT JOIN pg_catalog.pg_namespace owner_namespace ON owner_namespace.oid=owner.relnamespace
    LEFT JOIN pg_catalog.pg_am access_method ON access_method.oid=rel.relam
    WHERE ns.nspname=$1 AND rel.relname=$2`, [spec.schema, spec.name]);
  if (!rows.length) return null;
  const [row] = rows;
  if (row.table_schema !== spec.schema || row.table_name !== spec.table || row.amname !== 'btree'
      || !row.plain_keys || !matchesPredicate(row.predicate, spec.predicates)
      || row.indisunique !== spec.unique || row.indnullsnotdistinct !== spec.nullsNotDistinct
      || JSON.stringify(row.columns) !== JSON.stringify(spec.columns)) {
    throw new Error('同名索引的定义不符，拒绝修改：' + spec.qualifiedIndex);
  }
  return row;
}

async function applyConcurrentIndex(pool, input) {
  const spec = normalizeIndexSpec(input);
  const client = await pool.connect();
  let previousTimeout;
  let cleanupError;
  try {
    const { rows } = await client.query(`
      SELECT current_setting('lock_timeout') AS lock_timeout, current_setting('statement_timeout') AS statement_timeout
    `);
    previousTimeout = rows[0];
    await client.query(`
      SELECT pg_catalog.set_config('lock_timeout', '2s', false), pg_catalog.set_config('statement_timeout', '60s', false)
    `);
    const existing = await inspectIndex(client, spec);
    if (existing && existing.indisvalid && existing.indisready) return;
    if (existing) {
      if (existing.has_constraint) throw new Error('拒绝自动移除承载约束的无效索引：' + spec.qualifiedIndex);
      await client.query('DROP INDEX CONCURRENTLY ' + spec.qualifiedIndex);
    }
    await client.query(spec.create);
    const created = await inspectIndex(client, spec);
    if (!created || !created.indisvalid || !created.indisready) {
      throw new Error('并发创建后索引未生效：' + spec.qualifiedIndex);
    }
  } finally {
    if (previousTimeout !== undefined) {
      try {
        await client.query(`
          SELECT pg_catalog.set_config('lock_timeout', $1, false), pg_catalog.set_config('statement_timeout', $2, false)
        `, [previousTimeout.lock_timeout, previousTimeout.statement_timeout]);
      } catch (error) { cleanupError = error; }
    }
    client.release(cleanupError);
  }
}

module.exports = { applyConcurrentIndex };

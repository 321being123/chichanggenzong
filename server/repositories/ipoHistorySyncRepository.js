const { pool } = require('../db/connection');

// 自 server/jobs/ipoHistorySync.js 抽取的 SQL 执行函数：语句原样搬迁，返回 pg 原始结果（rows/rowCount），调用方零改动。
async function select_ops_job_schedule_slots(params, client = pool) {
  return client.query(`SELECT scheduled_for FROM ops.job_schedule_slots WHERE slot_id=$1 LIMIT 1`, params);
}

async function select_job_runs(params, client = pool) {
  return client.query(`SELECT id,status,detail FROM job_runs WHERE job=$1
        AND (started_at AT TIME ZONE 'Asia/Shanghai')::date =
            (now() AT TIME ZONE 'Asia/Shanghai')::date
        ORDER BY id DESC LIMIT 20`, params);
}

async function update_job_runs(params, client = pool) {
  return client.query(`UPDATE job_runs SET status='running', started_at=now(), finished_at=NULL,
          locked_until=now() + interval '1 hour', detail=$2 WHERE id=$1`, params);
}

async function select_ops_sync_cursors(params, client = pool) {
  return client.query(`SELECT last_success_date::text AS d FROM ops.sync_cursors WHERE scope_key=$1 AND dataset_code=$2`, params);
}

async function listMissingListedIpoIndustries(businessDate, targetCodes, client = pool) {
  const { rows } = await client.query(`
    SELECT h.security_code, i.canonical_code, issuer.company_id
      FROM ipo_history h
      JOIN core.instruments i USING (instrument_id)
      LEFT JOIN LATERAL (
        SELECT CASE WHEN count(*) = 1 THEN min(c.company_id) END AS company_id
          FROM (
            SELECT ci.company_id
              FROM core.company_instruments ci
             WHERE ci.instrument_id = i.instrument_id AND ci.relation_type = 'issued_by'
               AND (ci.valid_from IS NULL OR ci.valid_from <= $1::date)
               AND (ci.valid_to IS NULL OR ci.valid_to >= $1::date)
             ORDER BY ci.valid_from DESC NULLS LAST
             FETCH FIRST 1 ROW WITH TIES
          ) c
      ) issuer ON true
     WHERE h.market_code = 'CN' AND i.market = 'CN' AND i.asset_class = 'stock'
       AND COALESCE(h.market_type,'') <> '北交所'
       AND h.security_code !~ '^(92|82|83|87|43)' AND i.canonical_code NOT LIKE '%.BJ'
       AND h.ipo_status = 'listed'
       AND i.list_date < $1::date
       AND LEFT(h.listing_date, 10) = i.list_date::text
       AND (($2::text[] IS NOT NULL AND h.security_code = ANY($2::text[]))
            OR ($2::text[] IS NULL AND h.source_payload#>>'{industry_taxonomies,SW2021,status}' = 'pending_not_due'))
       AND NOT EXISTS (
         SELECT 1
           FROM core.company_industry_memberships m
           JOIN core.industry_nodes leaf USING (industry_node_id)
           JOIN core.industry_taxonomies tax USING (taxonomy_id)
           JOIN core.industry_nodes l2 ON l2.industry_node_id =
                CASE WHEN leaf.level = 2 THEN leaf.industry_node_id ELSE leaf.parent_id END
                AND l2.taxonomy_id = tax.taxonomy_id AND l2.level = 2
           JOIN core.industry_nodes root ON root.industry_node_id = l2.parent_id
                AND root.taxonomy_id = tax.taxonomy_id AND root.level = 1
          WHERE m.company_id = issuer.company_id AND tax.taxonomy_code = 'SW2021'
            AND leaf.level IN (2, 3) AND m.source_id IS NOT NULL
            AND COALESCE(GREATEST(m.valid_from, m.announced_at),
                         (m.created_at AT TIME ZONE 'Asia/Shanghai')::date) <= $1::date
            AND (m.valid_to > $1::date OR (m.valid_to IS NULL AND m.is_current))
       )
     ORDER BY h.security_code`, [businessDate, targetCodes.length ? targetCodes : null]);
  return rows;
}

module.exports = {
  listMissingListedIpoIndustries,
  select_ops_job_schedule_slots,
  select_job_runs,
  update_job_runs,
  select_ops_sync_cursors,
};

const { pool } = require('../db/connection');

// 套利换股结算的数据访问：案件/持仓读取与结算单读写全部集中在此。
// 业务判定（标题筛选口径、比例校验、取整、幂等对账）仍在 stockSwapSettlement 服务内。

// 挂着「换股实施/登记类」公告的换股案件（含证据公告信息）。
async function selectImplementedSwapCases(patterns, targetDate, client = pool) {
  const { rows } = await client.query(
    `SELECT c.case_id,
            c.event_status,
            c.target_instrument_id,
            c.reference_instrument_id,
            c.swap_ratio,
            c.target_swap_price,
            c.reference_swap_price,
            si.canonical_code AS source_code,
            si.name           AS source_name,
            si.status         AS source_status,
            si.delist_date::text AS source_delist_date,
            ev.document_id    AS evidence_document_id,
            ev.title          AS evidence_title,
            ev.announced_at   AS evidence_announced_at
       FROM event.arbitrage_cases c
       JOIN core.instruments si ON si.instrument_id = c.target_instrument_id
       JOIN LATERAL (
         SELECT doc.document_id, doc.title, doc.announced_at
           FROM event.arbitrage_case_documents ad
           JOIN event.documents doc ON doc.document_id = ad.document_id
          WHERE ad.case_id = c.case_id
            AND doc.title LIKE ANY($1::text[]) AND doc.announced_at <= $2::date
          ORDER BY doc.announced_at ASC, doc.document_id ASC
          LIMIT 1
       ) ev ON TRUE
      WHERE c.strategy_type = 'a_share_swap'
        AND COALESCE(c.swap_ratio, 0) > 0
        AND c.target_instrument_id IS NOT NULL
      ORDER BY ev.announced_at ASC, c.case_id ASC`,
    [patterns, targetDate]
  );
  return rows;
}

// 已入库的官方实施结果若只关联合并方、未关联被合并方案件，必须标记证据缺口。
// 该查询只发现待核查对象，不推断条款、不改写关联或生成持仓结算。
async function selectUnlinkedImplementationCandidates(targetDate, client = pool) {
  const { rows } = await client.query(
    `SELECT c.case_id, MIN(d.document_id) AS document_id
       FROM event.arbitrage_cases c
       JOIN core.instruments si ON si.instrument_id=c.target_instrument_id
       JOIN core.instruments ri ON ri.instrument_id=c.reference_instrument_id
       JOIN event.arbitrage_cases ac ON ac.target_instrument_id=c.reference_instrument_id AND ac.strategy_type='a_share_swap'
       JOIN event.arbitrage_case_documents ad ON ad.case_id=ac.case_id
       JOIN event.documents d ON d.document_id=ad.document_id
       JOIN ops.data_sources ds ON ds.source_id=d.source_id
      WHERE c.strategy_type='a_share_swap' AND c.reference_instrument_id IS NOT NULL
        AND c.target_instrument_id<>c.reference_instrument_id AND c.swap_ratio>0
        -- 已知仍在市的目标、已退市的参考证券构成反向案件，不能把合并方当成待换股的被合并方。
        AND NOT (COALESCE(si.status,'')='listed' AND COALESCE(ri.status,'')='delisted'
          AND ri.delist_date IS NOT NULL AND ri.delist_date <= $1::date)
        AND ds.source_code IN ('sse','szse') AND d.announced_at <= $1::date
        AND (d.title LIKE '%换股实施结果%' OR d.title LIKE '%实施情况暨新增股份上市%')
        AND d.title LIKE '%换股吸收合并%' AND LENGTH(TRIM(si.name))>=2 AND POSITION(si.name IN d.title)>0
        AND EXISTS (SELECT 1 FROM positions p WHERE p.quantity>0 AND (p.instrument_id=c.target_instrument_id OR p.code=split_part(si.canonical_code,'.',1)))
        AND NOT EXISTS (SELECT 1 FROM event.arbitrage_case_documents linked
          JOIN event.documents ld ON ld.document_id=linked.document_id
          WHERE linked.case_id=c.case_id AND ld.announced_at <= $1::date
            AND (ld.title LIKE '%换股实施结果%' OR ld.title LIKE '%实施情况暨新增股份上市%' OR ld.title LIKE '%证券变更登记完成%'))
      GROUP BY c.case_id ORDER BY c.case_id`, [targetDate]);
  return rows;
}

// 带有效合并方（reference 与 target 不同）的换股案件，用于补齐 reference 为空的实施案。
async function selectSwapPairs(client = pool) {
  const { rows } = await client.query(
    `SELECT c.case_id,
            c.target_instrument_id,
            c.reference_instrument_id,
            c.swap_ratio,
            ri.canonical_code AS reference_code,
            ri.name           AS reference_name,
            ri.status         AS reference_status,
            ri.delist_date::text AS reference_delist_date
       FROM event.arbitrage_cases c
       JOIN core.instruments ri ON ri.instrument_id = c.reference_instrument_id
      WHERE c.strategy_type = 'a_share_swap'
        AND c.reference_instrument_id IS NOT NULL
        AND c.reference_instrument_id <> c.target_instrument_id
        AND COALESCE(c.swap_ratio, 0) > 0
      ORDER BY c.case_id`
  );
  return rows;
}

// 仍持有被合并方证券的账户持仓（按账户汇总数量与成本总额）。
async function selectSourceHoldings(sourceInstrumentId, code, client = pool) {
  const { rows } = await client.query(
    `SELECT username,
            account_name,
            MAX(account_id)              AS account_id,
            MAX(type)                    AS type,
            MAX(subtype)                 AS subtype,
            SUM(quantity)                AS quantity,
            SUM(quantity * cost)         AS cost_total
       FROM positions
      WHERE quantity > 0
        AND (instrument_id = $1 OR code = $2)
      GROUP BY username, account_name
      ORDER BY username, account_name`,
    [sourceInstrumentId, code]
  );
  return rows;
}

// 与账户改名共用同一锁序：先锁 accounts 行并按不可变 account_id 重定位当前账户名，再锁 account_data。
async function lockAccountForSwap({ username, accountName, accountId }, client) {
  if (accountId) {
    const { rows } = await client.query(
      'SELECT id, username, account_name FROM accounts WHERE username=$1 AND id=$2 FOR UPDATE',
      [username, accountId]
    );
    return rows[0] || null;
  }
  const { rows } = await client.query(
    'SELECT id, username, account_name FROM accounts WHERE username=$1 AND account_name=$2 FOR UPDATE',
    [username, accountName]
  );
  return rows[0] || null;
}

// 与账本及快照导入共享账户版本行锁，读持仓之前取得，缺失时失败关闭。
async function lockAccountVersion(username, accountName, client) {
  const { rows } = await client.query(
    'SELECT version FROM account_data WHERE username=$1 AND account_name=$2 FOR UPDATE',
    [username, accountName]
  );
  return rows[0] || null;
}

async function selectAccountSourceHolding(username, accountName, sourceInstrumentId, code, client) {
  const { rows } = await client.query(
    `SELECT MAX(account_id) AS account_id, MAX(type) AS type, MAX(subtype) AS subtype,
            COALESCE(SUM(quantity),0) AS quantity, COALESCE(SUM(quantity*cost),0) AS cost_total
       FROM positions WHERE username=$1 AND account_name=$2 AND quantity>0
        AND (instrument_id=$3 OR code=$4)`,
    [username, accountName, sourceInstrumentId, code]
  );
  return rows[0] || null;
}

// 当前剩余的被合并方持仓数量（用于幂等对账）。
async function selectCurrentSourceQuantity(username, accountName, sourceInstrumentId, code, client = pool) {
  const { rows } = await client.query(
    `SELECT COALESCE(SUM(quantity), 0) AS quantity
       FROM positions
      WHERE username = $1 AND account_name = $2
        AND (instrument_id = $3 OR code = $4)`,
    [username, accountName, sourceInstrumentId, code]
  );
  return rows[0] || null;
}

// 账户原本已持有的合并方持仓（换股所得要与之合并）。
async function selectExistingTargetHolding(username, accountName, targetInstrumentId, code, client = pool) {
  const { rows } = await client.query(
    `SELECT COALESCE(SUM(quantity), 0)            AS quantity,
            COALESCE(SUM(quantity * cost), 0)     AS cost_total,
            MAX(type)                             AS type,
            MAX(subtype)                          AS subtype
       FROM positions
      WHERE username = $1 AND account_name = $2
        AND (instrument_id = $3 OR code = $4)`,
    [username, accountName, targetInstrumentId, code]
  );
  return rows[0] || null;
}

// 结算单写入（唯一键冲突时不覆盖已执行结果）。
async function insertSettlement(plan, client = pool) {
  const { rows } = await client.query(
    `INSERT INTO event.stock_swap_settlements
       (case_id, username, account_name, account_id, source_instrument_id, target_instrument_id,
        settlement_date, ratio_applied, source_quantity, target_quantity, existing_target_quantity,
        cost_total_before, cost_unit_after, status, evidence_document_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'pending',$14)
     ON CONFLICT (case_id, username, account_name, source_instrument_id) DO NOTHING
     RETURNING *`,
    [plan.case_id, plan.username, plan.account_name, plan.account_id,
     plan.source_instrument_id, plan.target_instrument_id, plan.settlement_date,
     plan.ratio_applied, plan.source_quantity, plan.target_quantity, plan.existing_target_quantity,
     plan.cost_total_before, plan.cost_unit_after, plan.evidence_document_id]
  );
  return rows[0] || null;
}

// 按唯一键范围读取既有结算单。
async function selectSettlementByScope(caseId, username, accountName, sourceInstrumentId, client = pool) {
  const { rows } = await client.query(
    `SELECT * FROM event.stock_swap_settlements
      WHERE case_id=$1 AND username=$2 AND account_name=$3 AND source_instrument_id=$4`,
    [caseId, username, accountName, sourceInstrumentId]
  );
  return rows[0] || null;
}

// 按账户不可变 ID（优先）或唯一名称定位并加行锁读取既有结算单（用于改名并发与幂等去重）。
async function selectSettlementByAccountIdentity(caseId, username, accountId, accountName, sourceInstrumentId, client = pool) {
  const { rows } = await client.query(
    `SELECT * FROM event.stock_swap_settlements
      WHERE case_id=$1 AND username=$2 AND source_instrument_id=$5
        AND (
          ($3::text IS NOT NULL AND account_id = $3)
          OR (account_id IS NULL AND account_name = $4)
          OR account_name = $4
        )
      ORDER BY CASE WHEN ($3::text IS NOT NULL AND account_id = $3) THEN 0 ELSE 1 END, settlement_id ASC
      LIMIT 1
      FOR UPDATE`,
    [caseId, username, accountId || null, accountName, sourceInstrumentId]
  );
  return rows[0] || null;
}

// 更新结算状态与执行结果。
async function updateSettlementStatus(settlementId, status, patch = {}, client = pool) {
  await client.query(
    `UPDATE event.stock_swap_settlements
        SET status = $2,
            applied_trade_ids = COALESCE($3::jsonb, applied_trade_ids),
            error_message = $4,
            applied_at = CASE WHEN $2 = 'applied' THEN now() ELSE applied_at END,
            updated_at = now()
      WHERE settlement_id = $1`,
    [settlementId, status,
     patch.tradeIds ? JSON.stringify(patch.tradeIds) : null,
     patch.error ? String(patch.error).slice(0, 1000) : null]
  );
}

// 最新一条净值里的「首页资产基准」快照（换股后需要同步，否则净值任务对不上持仓）。
async function selectLatestHomepageBasis(username, accountName, client = pool) {
  const { rows } = await client.query(
    `SELECT to_char(nav_date, 'YYYY-MM-DD') AS date, diagnostics->'homepageBasis' AS basis
       FROM nav_history
      WHERE username=$1 AND account_name=$2
      ORDER BY nav_date DESC
      LIMIT 1`,
    [username, accountName]
  );
  return rows[0] || null;
}

// 回写首页资产基准（只覆盖 homepageBasis 键，其它诊断信息保持不变）。
async function updateHomepageBasis(username, accountName, date, basis, client = pool) {
  await client.query(
    `UPDATE nav_history
        SET diagnostics = (COALESCE(diagnostics, '{}'::jsonb) - 'receiptToken') || jsonb_build_object('homepageBasis', $4::jsonb)
      WHERE username=$1 AND account_name=$2 AND nav_date=$3::date`,
    [username, accountName, date, JSON.stringify(basis)]
  );
}

// 某只标的在该账户持仓表里的当前价（用于换股后给基准补价）。
async function selectPositionPrice(username, accountName, code, client = pool) {
  const { rows } = await client.query(
    `SELECT price FROM positions
      WHERE username=$1 AND account_name=$2 AND code=$3
      ORDER BY id DESC LIMIT 1`,
    [username, accountName, code]
  );
  return rows[0] || null;
}

module.exports = {
  selectImplementedSwapCases,
  selectUnlinkedImplementationCandidates,
  selectSwapPairs,
  selectSourceHoldings,
  selectCurrentSourceQuantity,
  lockAccountForSwap,
  lockAccountVersion,
  selectAccountSourceHolding,
  selectExistingTargetHolding,
  insertSettlement,
  selectSettlementByScope,
  selectSettlementByAccountIdentity,
  updateSettlementStatus,
  selectLatestHomepageBasis,
  updateHomepageBasis,
  selectPositionPrice,
};

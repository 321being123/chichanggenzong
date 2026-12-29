'use strict';

// 选股批次、候选与组合发布写入仓储（2026-12-28 Item 11 拆分自 stockSelectionRepository.js）
const crypto = require('crypto');
const { executorOf } = require('./sqlPredicates');

// ========== 写操作 ==========
async function upsertStrategy(tx, strategy) {
  const exec = executorOf(tx);
  const { rows } = await exec(`
    INSERT INTO analytics.stock_selection_strategies
      (strategy_code, market, version, formula_version, adapter_version, risk_version, industry_version, effective_from, parameters, content_hash)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10)
    ON CONFLICT (strategy_code, market, version) DO UPDATE
      SET parameters = analytics.stock_selection_strategies.parameters
    RETURNING strategy_id, content_hash`, [
    strategy.strategyCode, strategy.market, strategy.version, strategy.formulaVersion,
    strategy.adapterVersion || null, strategy.riskVersion || null, strategy.industryVersion || null,
    strategy.effectiveFrom || null, JSON.stringify(strategy.parameters || {}), strategy.contentHash,
  ]);
  const row = rows[0];
  // 已使用版本不可原位改参：同版本但参数哈希不同直接失败，要求新建版本。
  if (row.content_hash !== strategy.contentHash) {
    const error = new Error('该策略版本已用不同参数发布，禁止原位改参，请新建版本');
    error.status = 409;
    throw error;
  }
  return row.strategy_id;
}

/** 已登记策略的当前 id（取最新生效版本）；没登记过返回 null，不自动创建。 */
async function findStrategyId({ market, strategyCode }, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT strategy_id FROM analytics.stock_selection_strategies
     WHERE market = $1 AND strategy_code = $2
     ORDER BY effective_from DESC NULLS LAST, strategy_id DESC LIMIT 1`, [market, strategyCode]);
  return rows[0] ? Number(rows[0].strategy_id) : null;
}

async function findRunByIdempotencyKey(tx, { strategyId, market, asOfDate, runKind, inputHash, ownerUsername, ownerSubjectId, periodType, isShadow }) {
  const exec = executorOf(tx);
  // 影子与正式是两个渠道：同输入也不能互相复用（方案 27.8），周期类型参与身份但缺省按 V1 口径。
  // 主体（迁移187 的 users.subject_id）参与身份：账号删除重建后同名不能继承旧结果（方案 27.9）。
  const { rows } = await exec(`
    SELECT run_id FROM analytics.stock_selection_runs
     WHERE strategy_id = $1 AND market = $2 AND as_of_date = $3::date AND run_kind = $4
       AND COALESCE(period_type, 'quarter') = COALESCE($7, 'quarter')
       AND is_shadow = $8
       AND input_hash = $5 AND COALESCE(owner_username,'') = COALESCE($6,'')
       AND ($9::text IS NULL OR COALESCE(owner_subject_id::text,'') = $9::text)
     LIMIT 1`,
  [strategyId, market, asOfDate, runKind, inputHash, ownerUsername || null, periodType || null, isShadow === true,
    ownerSubjectId || null]);
  return rows[0] ? Number(rows[0].run_id) : null;
}

/**
 * 修订域：季度、日、周各自递增（方案 27.7「非影子正式 revision 在同市场/策略/类型/周期内递增」）。
 * 季度与日/周不能共用同一分支：季度也带 period_type/period_key，若只用日/周过滤条件，
 * MAX 会恒为 0，第二次修订又从 1 开始并撞旧季度唯一索引（AC-02）。
 */
async function nextRevision(tx, { market, quarter, strategyId, periodType, periodKey, runKind }) {
  const exec = executorOf(tx);
  const type = periodType || (runKind === 'quarterly' ? 'quarter' : null);
  if (type === 'quarter' || runKind === 'quarterly') {
    // V1 只写 quarter（period_key 可能尚未回填），V2 写 period_key；两种身份都要能匹配到同一域。
    const key = periodKey || (quarter ? `Q:${quarter}` : null);
    const { rows } = await exec(`
      SELECT COALESCE(MAX(revision), 0)::int AS max_revision
        FROM analytics.stock_selection_runs
       WHERE market = $1 AND strategy_id = $2 AND run_kind = 'quarterly' AND is_shadow = false
         AND (
           ($3::text IS NOT NULL AND period_key = $3::text)
           OR ($4::text IS NOT NULL AND quarter = $4::text)
         )`,
    [market, strategyId, key, quarter || null]);
    return Number(rows[0].max_revision || 0) + 1;
  }
  if (type === 'day' || type === 'week') {
    const kind = runKind || (type === 'day' ? 'daily' : 'weekly');
    const { rows } = await exec(`
      SELECT COALESCE(MAX(revision), 0)::int AS max_revision
        FROM analytics.stock_selection_runs
       WHERE market = $1 AND strategy_id = $2 AND run_kind = $3
         AND period_type = $4 AND period_key = $5 AND is_shadow = false`,
    [market, strategyId, kind, type, periodKey]);
    return Number(rows[0].max_revision || 0) + 1;
  }
  const { rows } = await exec(`
    SELECT COALESCE(MAX(revision), 0)::int AS max_revision
      FROM analytics.stock_selection_runs
     WHERE market = $1 AND quarter = $2 AND strategy_id = $3 AND run_kind = 'quarterly'`,
  [market, quarter, strategyId]);
  return Number(rows[0].max_revision || 0) + 1;
}

async function insertRun(tx, run) {
  const exec = executorOf(tx);
  // V2 周期默认值：V1 调用只传 runKind/quarter，也要落到同一套周期语义，不能留 NULL 让筛选漏掉旧批次。
  const periodType = run.periodType || (run.runKind === 'quarterly' ? 'quarter' : null);
  const periodKey = run.periodKey || (run.runKind === 'quarterly' && run.quarter ? `Q:${run.quarter}` : null);
  const { rows } = await exec(`
    INSERT INTO analytics.stock_selection_runs
      (strategy_id, market, run_kind, owner_username, quarter, as_of_date, knowledge_cutoff,
       execution_status, quality_status, business_status, input_hash, input_manifest,
       universe_count, pending_count, selected_count, market_pb, market_pe, benchmark_code,
       valuation_method, position_ratio, budget_ratio, revision, published_at, supersedes_run_id, request_id,
       period_type, period_key, period_start, period_end, source_daily_run_id,
       settings_revision, settings_hash, owner_subject_id, revision_reason, computed_at, is_shadow)
    VALUES ($1,$2,$3,$4,$5,$6::date,$7::timestamptz,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,
            $26,$27,$28::date,$29::date,$30,$31,$32,$33,$34,$35::timestamptz,$36)
    RETURNING run_id`, [
    run.strategyId, run.market, run.runKind, run.ownerUsername || null, run.quarter || null,
    run.asOfDate, run.knowledgeCutoff, run.executionStatus, run.qualityStatus, run.businessStatus,
    run.inputHash, JSON.stringify(run.inputManifest || {}), run.universeCount, run.pendingCount,
    run.selectedCount, run.marketPb, run.marketPe, run.benchmarkCode, run.valuationMethod,
    run.positionRatio, run.budgetRatio, run.revision, run.publishedAt || null,
    run.supersedesRunId || null, run.requestId || null,
    periodType, periodKey, run.periodStart || null, run.periodEnd || null,
    run.sourceDailyRunId || null, run.settingsRevision === undefined ? null : run.settingsRevision,
    run.settingsHash || null, run.ownerSubjectId || null, run.revisionReason || null,
    run.computedAt || null, run.isShadow === true,
  ]);
  return Number(rows[0].run_id);
}

/**
 * 年度事实指纹（B3-2）：只对参与判定的字段做固定顺序规范化后哈希。
 * 淘汰股裁剪 `annual.years` 时保存该指纹，详情页回查原表后只有重算指纹一致，
 * 才能把今日数据当作该 run 冻结的当年事实展示；不一致必须显式标 `historicalReplayVerified:false`。
 */
function annualYearsDigest(years) {
  const rows = (Array.isArray(years) ? years : []).map(row => [
    Number(row.year),
    row.profit === undefined ? null : row.profit,
    row.profitCurrency || null,
    row.dividend === undefined ? null : row.dividend,
    row.dividendKnown === true,
    Array.isArray(row.dividendCurrencies) ? row.dividendCurrencies.map(String) : [],
    row.dividendCurrencyUnknown === true,
    row.complete === true,
    row.sourceVersion || null,
    row.dividendBasis || null,
  ]).sort((a, b) => Number(a[0]) - Number(b[0]));
  return crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

// 淘汰状态（FAIL / NOT_APPLICABLE / RISK）不再进入排名与组合，11 年年度数组只作历史解释用。
const ELIMINATED_FILTER_STATUSES = new Set(['FAIL', 'NOT_APPLICABLE', 'RISK']);

/**
 * 候选写入投影（B3-2）：
 * - `detail.ttm.evidenceRef` 与 `detail.ttmEvidenceRef` 是同一份 TTM 血缘，去掉前者只留一份；
 * - 淘汰股裁剪 `annual.years` 全量数组，但保留规则状态/原因码（`detail.rules`）、年度异常结论
 *   （`detail.anomaly`）、年度指纹与逐年 `sourceVersion`，不丢"当时为何被淘汰"的证据；
 * - 不修改传入对象：计算层后续还要用原始 detail 做输入指纹与发布质量裁决。
 */
function compactCandidateDetail(item) {
  const detail = Object.assign({}, item.detail || {}, {
    rules: item.rules || {},
    anomaly: item.anomaly || null,
    rankReady: item.rankReady !== false,
    rankBlockReasons: item.rankBlockReasons || [],
    riskStatus: item.riskStatus || null,
    valuationStatus: item.valuationStatus === undefined ? null : item.valuationStatus,
    valuationPassReason: item.valuationPassReason === undefined ? null : item.valuationPassReason,
    ttmEvidenceRef: item.ttmEvidenceRef || null,
    ttmStatusBasis: item.ttmStatusBasis || null,
  });
  detail.ttm = item.detail && item.detail.ttm ? Object.assign({}, item.detail.ttm) : null;
  if (detail.ttm) delete detail.ttm.evidenceRef;
  const annual = detail.annual;
  if (ELIMINATED_FILTER_STATUSES.has(String(item.filterStatus))
    && annual && Array.isArray(annual.years) && annual.years.length) {
    const sourceVersions = {};
    annual.years.forEach(row => {
      if (row && row.year !== undefined && row.sourceVersion) sourceVersions[String(row.year)] = row.sourceVersion;
    });
    detail.annual = Object.assign({}, annual, {
      yearsTrimmed: true,
      yearCount: annual.years.length,
      yearRange: [Number(annual.years[0].year), Number(annual.years[annual.years.length - 1].year)],
      yearsDigest: annualYearsDigest(annual.years),
      sourceVersions,
      years: [],
    });
  }
  return detail;
}

/**
 * 按需明细的内存闸门：淘汰/风险股的年史会被 compactCandidateDetail 裁掉，
 * 若延迟生成就得把完整 annual.years 常驻缓存（20 键实测反例 +50%）。
 * 这些行必须复用现行裁剪与指纹先做紧凑摘要，其余行才允许 lazy。
 */
function candidateDetailNeedsAnnualTrim(item) {
  const annual = item && item.detail && item.detail.annual;
  return ELIMINATED_FILTER_STATUSES.has(String(item && item.filterStatus))
    && !!annual && Array.isArray(annual.years) && annual.years.length > 0;
}

async function insertCandidates(tx, runId, candidates) {
  const exec = executorOf(tx);
  const chunkSize = 200;
  const insertColumns = [
    'run_id', 'instrument_id', 'company_id', 'code', 'name', 'industry_code', 'industry_name',
    'industry_system', 'industry_version', 'current_pb', 'historical_pb_max', 'current_pe',
    'profit_status', 'dividend_yield', 'equity_amount', 'equity_currency', 'equity_cny',
    'fx_rate', 'fx_date', 'pb_rank', 'pe_rank', 'dividend_rank', 'total_score', 'selection_order',
    'filter_status', 'data_quality_status', 'exclusion_reasons', 'detail',
    // V2 判定与证据列（V1 行写 null，不伪造）
    'historical_pb_min', 'pb_positive_extrema_ratio', 'pb_pe_product',
    'valuation_status', 'valuation_pass_reason', 'ttm_profit_status', 'rank_ready',
    'rank_block_reasons', 'pb_covered_days', 'pb_expected_days', 'pb_gap_days', 'pb_history_years',
  ];
  const JSON_COLUMNS = new Set(['exclusion_reasons', 'detail', 'rank_block_reasons']);
  const INT_COLUMNS = new Set(['pb_covered_days', 'pb_expected_days', 'pb_gap_days']);
  const DATE_COLUMNS = new Set(['fx_date']);
  // 一次写入全部列：filter_status / data_quality_status 是 NOT NULL，必须与行同批落库。
  for (let i = 0; i < candidates.length; i += chunkSize) {
    const chunk = candidates.slice(i, i + chunkSize);
    const values = [];
    const params = [];
    let p = 1;
    chunk.forEach(item => {
      values.push('(' + insertColumns.map(name => {
        const position = `$${p++}`;
        if (JSON_COLUMNS.has(name)) return `${position}::jsonb`;
        if (DATE_COLUMNS.has(name)) return `${position}::date`;
        return position;
      }).join(',') + ')');
      const coverage = item.pbCoverage || (item.detail && item.detail.pbWindow) || {};
      params.push(
        runId, item.instrumentId, item.companyId === undefined ? null : item.companyId, item.code, item.name || null,
        item.industry ? item.industry.code : null, item.industry ? item.industry.name : null,
        item.industry ? item.industry.system : null, item.industry ? item.industry.version : null,
        item.currentPb === undefined ? null : item.currentPb,
        item.historicalPbMax === undefined ? null : item.historicalPbMax,
        item.currentPe === undefined ? null : item.currentPe,
        item.profitStatus || 'unknown',
        item.dividendYield === undefined ? null : item.dividendYield,
        item.equityAmount === undefined ? null : item.equityAmount,
        item.equityCurrency || null,
        item.equityCny === undefined ? null : item.equityCny,
        item.fxRate === undefined ? null : item.fxRate,
        item.fxDate || null,
        item.pbRank === undefined ? null : item.pbRank,
        item.peRank === undefined ? null : item.peRank,
        item.dividendRank === undefined ? null : item.dividendRank,
        item.totalScore === undefined ? null : item.totalScore,
        item.selectionOrder === undefined ? null : item.selectionOrder,
        item.filterStatus, item.dataQualityStatus || 'partial',
        JSON.stringify(item.exclusionReasons || []),
        // 规则结果、原始事实副本与年度异常平铺保存，页面按 detail.rules / detail.annual 直接读取；
        // 淘汰股按 compactCandidateDetail 受控裁剪，纯冗余与全量年度数组不再重复占用 TOAST。
        JSON.stringify(compactCandidateDetail(item)),
        item.historicalPbMin === undefined ? null : item.historicalPbMin,
        item.pbPositiveExtremaRatio === undefined ? null : item.pbPositiveExtremaRatio,
        item.pbPeProduct === undefined ? null : item.pbPeProduct,
        item.valuationStatus === undefined ? null : item.valuationStatus,
        item.valuationPassReason === undefined ? null : item.valuationPassReason,
        item.ttmProfitStatus || null,
        item.rankReady === undefined ? null : item.rankReady === true,
        JSON.stringify(item.rankBlockReasons || []),
        toNullableInt(coverage.coveredDays, INT_COLUMNS),
        toNullableInt(coverage.expectedDays, INT_COLUMNS),
        toNullableInt(coverage.gapDays, INT_COLUMNS),
        coverage.historyYears === undefined || coverage.historyYears === null ? null : Number(coverage.historyYears),
      );
    });
    await exec(`
      INSERT INTO analytics.stock_selection_candidates (${insertColumns.join(', ')})
      VALUES ${values.join(',')}
      ON CONFLICT (run_id, instrument_id) DO NOTHING`, params);
  }
}

/** NUMERIC/INTEGER 列只接受可解析数字：undefined/null/NaN 统一写 NULL，不写 0。 */
function toNullableInt(value, _columns) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : null;
}

async function insertMembers(tx, runId, members) {
  if (!members.length) return;
  const exec = executorOf(tx);
  const values = [];
  const params = [];
  let p = 1;
  members.forEach(member => {
    values.push(`($${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++}::jsonb)`);
    params.push(runId, member.instrumentId, member.slotNo, member.industry ? member.industry.code : null,
      member.industry ? member.industry.system : null, member.industry ? member.industry.version : null,
      member.weightInMarketBudget, member.weightInEquityTarget, !!member.issuerDuplicate,
      member.weightInInvestedEquity === undefined ? null : member.weightInInvestedEquity,
      JSON.stringify({ selectionOrder: member.selectionOrder || null, code: member.code, name: member.name || null }));
  });
  await exec(`
    INSERT INTO analytics.stock_selection_portfolio_members
      (run_id, instrument_id, slot_no, industry_code, industry_system, industry_version,
       weight_in_market_budget, weight_in_equity_target, issuer_duplicate, weight_in_invested_equity, detail)
    VALUES ${values.join(',')}
    ON CONFLICT (run_id, instrument_id) DO NOTHING`, params);
}

/** 只有共享正式渠道可写发布指针；预览/回测/个人属诊断产物（方案 27.7）。 */
const PUBLISHABLE_RUN_KINDS = new Set(['quarterly', 'daily', 'weekly']);

/**
 * 发布前的执行身份校验（方案 27.7「发布前再次核验 slot_id、mode/market、当前租约与 executionToken」）。
 * 手动管理入口不带槽位，不臆造租约；但只要给了 slotId 或 token 之一，两者都必须真实有效。
 */
async function assertPublishLease(exec, options) {
  const slotId = options.slotId === undefined || options.slotId === null || options.slotId === '' ? null : Number(options.slotId);
  const token = options.executionToken === undefined || options.executionToken === null ? '' : String(options.executionToken);
  if (slotId === null && !token) return { verified: false, reason: 'manual_without_slot' };
  if (slotId === null || !token) {
    const error = new Error('发布必须同时提供有效槽位与执行令牌');
    error.status = 409;
    throw error;
  }
  const { rows } = await exec(`
    SELECT slot_id, job_code, status, execution_token,
           (lease_until IS NOT NULL AND lease_until > clock_timestamp()) AS lease_ok
      FROM ops.job_schedule_slots WHERE slot_id = $1 FOR UPDATE`, [slotId]);
  const slot = rows[0];
  if (!slot) {
    const error = new Error('执行槽位不存在，不能发布');
    error.status = 409;
    throw error;
  }
  if (slot.job_code !== 'stock_analysis_refresh') {
    const error = new Error('执行槽位不属于选股任务');
    error.status = 409;
    throw error;
  }
  if (slot.status !== 'running') {
    const error = new Error('执行槽位不在运行中，不能发布');
    error.status = 409;
    throw error;
  }
  if (String(slot.execution_token || '') !== token) {
    const error = new Error('执行令牌与当前租约不一致');
    error.status = 409;
    throw error;
  }
  if (!slot.lease_ok) {
    const error = new Error('执行租约已过期，不能发布');
    error.status = 409;
    throw error;
  }
  return { verified: true };
}

/**
 * 正式发布（V2 加固）：范围锁 + 前一版本比较 + 当前指针 + 不可变事件，同一事务提交。
 * V1 调用只传 { market, quarter }，行为与原实现一致（季度渠道）；V2 日/周按 period_key 分渠道。
 * 影子批次、私人批次、非共享季度/周度一律不得写正式指针。
 */
async function publishRun(tx, runId, options = {}) {
  const exec = executorOf(tx);
  const targetResult = await exec(`
    SELECT run_id, market, strategy_id, run_kind, quarter, period_type, period_key,
           period_start::text AS period_start, period_end::text AS period_end,
           as_of_date::text AS as_of_date, revision, is_shadow, quality_status, input_hash
      FROM analytics.stock_selection_runs WHERE run_id = $1`, [runId]);
  const target = targetResult.rows[0];
  if (!target) {
    const error = new Error('批次不存在');
    error.status = 404;
    throw error;
  }
  if (target.is_shadow) {
    const error = new Error('影子批次不得写入正式发布指针');
    error.status = 409;
    throw error;
  }
  // 存储层白名单与服务层 isFormal 同口径：预览/回测/个人即使带合法 period_key 也不得发布（AC-09）。
  if (target.run_kind === 'personal') {
    const error = new Error('个人测算结果不得发布为公共组合');
    error.status = 409;
    throw error;
  }
  if (!PUBLISHABLE_RUN_KINDS.has(String(target.run_kind))) {
    const error = new Error('该类型批次不得发布为正式组合');
    error.status = 409;
    throw error;
  }
  // 执行身份校验：槽位必须仍在运行、令牌一致且租约未过期，否则拒绝移动正式指针（AC-04）。
  await assertPublishLease(exec, options);
  const periodType = target.period_type || 'quarter';
  const periodKey = target.period_key || (options.quarter && target.run_kind === 'quarterly' ? `Q:${options.quarter}` : null);
  if (!periodKey) {
    // 预览批次没有周期身份，原实现也不发布它们；这里显式拒绝而不是写一条无渠道的指针。
    const error = new Error('该批次没有可发布的周期身份');
    error.status = 409;
    throw error;
  }
  if (target.quality_status !== 'passed' && !options.allowPartial) {
    const error = new Error('质量未通过，不能发布正式组合');
    error.status = 409;
    throw error;
  }

  const lockKey = `stock_selection_publish:${target.market}:${target.strategy_id}:${periodType}:${periodKey}`;
  await exec(`SELECT pg_advisory_xact_lock(hashtext($1))`, [lockKey]);

  // 前一版本：同渠道已发布且 revision 更高时拒绝，防止旧批次覆盖新结论。
  const currentResult = await exec(`
    SELECT run_id, revision FROM analytics.stock_selection_runs
     WHERE market = $1 AND strategy_id = $2
       AND COALESCE(period_type, 'quarter') = $3 AND COALESCE(period_key, '') = $4
       AND is_shadow = false AND published_at IS NOT NULL AND run_id <> $5
     ORDER BY revision DESC, run_id DESC LIMIT 1`,
  [target.market, target.strategy_id, periodType, periodKey, runId]);
  const current = currentResult.rows[0] || null;
  const targetRevision = Number(target.revision || 0);
  if (current && Number(current.revision) >= targetRevision) {
    const error = new Error('该周期已有更新版本，本次发布未通过前一版本比较');
    error.status = 409;
    throw error;
  }
  // CAS：调用方若声明了期望旧指针，就必须真的匹配（首次发布对"无前驱"同样校验）。
  if (options.expectedRunId !== undefined && options.expectedRunId !== null
    && Number(options.expectedRunId) !== (current ? Number(current.run_id) : 0)) {
    const error = new Error('发布指针已被其他批次改变，请刷新后重试');
    error.status = 409;
    throw error;
  }

  await exec(`UPDATE analytics.stock_selection_runs SET published_at = now(), execution_status = 'succeeded' WHERE run_id = $1`, [runId]);

  const pointer = await exec(`
    INSERT INTO analytics.stock_selection_publications
      (market, strategy_id, period_type, period_key, period_start, period_end, run_id,
       pointer_revision, activated_at, actor, reason)
    VALUES ($1,$2,$3,$4,$5::date,$6::date,$7,1,$8,$9,$10)
    ON CONFLICT (market, strategy_id, period_type, period_key) DO UPDATE
      SET run_id = EXCLUDED.run_id,
          period_start = COALESCE(EXCLUDED.period_start, analytics.stock_selection_publications.period_start),
          period_end = COALESCE(EXCLUDED.period_end, analytics.stock_selection_publications.period_end),
          pointer_revision = analytics.stock_selection_publications.pointer_revision + 1,
          activated_at = EXCLUDED.activated_at,
          -- 修订后的指针必须等本次提交的可见确认；沿用旧 visible_at 会把历史发布时刻回推给新版本（AC-05）
          visible_at = NULL,
          actor = EXCLUDED.actor,
          reason = EXCLUDED.reason
    RETURNING publication_id, pointer_revision`,
  [target.market, target.strategy_id, periodType, periodKey, target.period_start, target.period_end, runId,
    new Date(), options.actor || null, options.reason || null]);
  const pointerRow = pointer.rows[0] || {};

  // 不可变事件：真实发布历史由事件链推导，不改写旧事件的结束时间。
  const action = current ? 'correct' : 'publish';
  const eventResult = await exec(`
    INSERT INTO analytics.stock_selection_publication_events
      (market, strategy_id, period_type, period_key, action, from_run_id, to_run_id,
       from_strategy_id, to_strategy_id, pointer_revision, actor, subject_id, slot_id,
       execution_token, input_hash, reason)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$2,$2,$8,$9,$10,$11,$12,$13,$14)
    RETURNING event_id`,
  [target.market, target.strategy_id, periodType, periodKey, action,
    current ? Number(current.run_id) : null, runId, Number(pointerRow.pointer_revision || 1),
    options.actor || null, options.subjectId || null, options.slotId || null,
    options.executionToken || null, target.input_hash || null, options.reason || null]);

  return {
    published: true,
    previousRunId: current ? Number(current.run_id) : null,
    action,
    pointerRevision: Number(pointerRow.pointer_revision || 1),
    eventId: Number((eventResult.rows[0] || {}).event_id || 0),
    periodType,
    periodKey,
  };
}

/**
 * 提交后的可见确认：事务开始时的 now() 不能冒称"对外可见时刻"（方案 27.7）。
 * 由上层层在事务成功提交后调用；未取得确认时 real_publication_replay 不据此回推交易时刻。
 */
async function markPublicationVisible({ runId, eventId }, tx) {
  const exec = executorOf(tx);
  let eventConfirmed = false;
  if (eventId) {
    const updated = await exec(
      `UPDATE analytics.stock_selection_publication_events SET visible_at = now()
        WHERE event_id = $1 AND visible_at IS NULL RETURNING event_id`, [eventId]);
    eventConfirmed = updated.rows.length > 0;
    if (!eventConfirmed) {
      const existing = await exec(`SELECT visible_at FROM analytics.stock_selection_publication_events WHERE event_id = $1`, [eventId]);
      eventConfirmed = !!(existing.rows[0] && existing.rows[0].visible_at);
    }
  }
  const pointerUpdated = await exec(
    `UPDATE analytics.stock_selection_publications SET visible_at = now()
      WHERE run_id = $1 AND visible_at IS NULL RETURNING publication_id`, [runId]);
  let pointerConfirmed = pointerUpdated.rows.length > 0;
  if (!pointerConfirmed) {
    // 指针已被后续发布改写时，本次发布的可见确认不能算成功（返回 false 由上层记待补）。
    const existing = await exec(`SELECT visible_at FROM analytics.stock_selection_publications WHERE run_id = $1`, [runId]);
    pointerConfirmed = !!(existing.rows[0] && existing.rows[0].visible_at);
  }
  // 不再无条件返回 true：调用方必须能区分"确认成功"和"提交后可见时刻仍待补"（AC-05）。
  return { ok: pointerConfirmed, eventConfirmed, pointerConfirmed };
}

/** 当前发布指针（按渠道精确读取）；没有指针时返回 null，不猜。 */
async function findPublication({ market, strategyId, periodType, periodKey }, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT p.publication_id, p.market, p.strategy_id, p.period_type, p.period_key,
           p.period_start::text AS period_start, p.period_end::text AS period_end,
           p.run_id, p.pointer_revision, p.activated_at, p.visible_at
      FROM analytics.stock_selection_publications p
     WHERE p.market = $1 AND ($2::bigint IS NULL OR p.strategy_id = $2::bigint)
       AND ($3::text IS NULL OR p.period_type = $3::text)
       AND ($4::text IS NULL OR p.period_key = $4::text)
     ORDER BY p.activated_at DESC, p.publication_id DESC LIMIT 1`,
  [market, strategyId || null, periodType || null, periodKey || null]);
  return rows[0] || null;
}

async function listPublicationEvents({ market, periodType, periodKey, limit = 50 }, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT event_id, market, strategy_id, period_type, period_key, action,
           from_run_id, to_run_id, from_strategy_id, to_strategy_id, pointer_revision,
           actor, subject_id, slot_id, execution_token, input_hash, reason, occurred_at, visible_at
      FROM analytics.stock_selection_publication_events
     WHERE market = $1
       AND ($2::text IS NULL OR period_type = $2::text)
       AND ($3::text IS NULL OR period_key = $3::text)
     ORDER BY event_id DESC LIMIT $4`,
  [market, periodType || null, periodKey || null, limit]);
  return rows;
}

/**
 * 真实发布回放的证据（方案 27.7 生效历史 / 27.21 C04 / 27.23 E02）：按渠道返回**完整事件序列**，
 * 不是每个周期一条。首次发布、修订、回滚、激活/停用都要按发生顺序保留，
 * 回放时逐事件重建持仓区间；用 MAX(visible_at) 拼一条会把首次发布与它的持仓区间抹掉。
 * 同时带上目标批次的完成/质量/业务状态与选中计数：只有这些证据都在，才能区分
 * "已验证的零合格空仓"和"成员丢失/未知"（E02）。
 */
async function loadPublicationReplayEvidence({ market, periodType, periodKeys, strategyCode }, tx) {
  if (!periodKeys || !periodKeys.length) return new Map();
  const exec = executorOf(tx);
  const { rows } = await exec(`
    SELECT e.period_key, e.event_id, e.action, e.to_run_id, e.from_run_id,
           e.visible_at, e.occurred_at, e.pointer_revision, e.actor, e.reason,
           r.execution_status, r.quality_status, r.business_status,
           r.selected_count, r.pending_count, r.universe_count
      FROM analytics.stock_selection_publication_events e
      JOIN analytics.stock_selection_strategies s ON s.strategy_id = e.strategy_id
      LEFT JOIN analytics.stock_selection_runs r ON r.run_id = e.to_run_id
     WHERE e.market = $1 AND e.period_type = $2 AND e.period_key = ANY($3::text[])
       AND e.action IN ('publish','correct','rollback','activate','deactivate')
       AND ($4::text IS NULL OR s.strategy_code = $4::text)
     ORDER BY e.period_key, e.occurred_at NULLS LAST, e.event_id`,
  [market, periodType, periodKeys, strategyCode || null]);
  const byPeriod = new Map();
  rows.forEach(row => {
    if (!byPeriod.has(row.period_key)) byPeriod.set(row.period_key, []);
    byPeriod.get(row.period_key).push(row);
  });
  return byPeriod;
}

async function markRunFailure(tx, runId, { executionStatus, qualityStatus, businessStatus }) {
  const exec = executorOf(tx);
  await exec(`
    UPDATE analytics.stock_selection_runs
       SET execution_status = $2, quality_status = $3, business_status = $4
     WHERE run_id = $1`, [runId, executionStatus, qualityStatus, businessStatus]);
}

// ========== 读接口 ==========

module.exports = {
  upsertStrategy,
  findStrategyId,
  findRunByIdempotencyKey,
  nextRevision,
  insertRun,
  annualYearsDigest,
  compactCandidateDetail,
  candidateDetailNeedsAnnualTrim,
  insertCandidates,
  toNullableInt,
  insertMembers,
  assertPublishLease,
  publishRun,
  markPublicationVisible,
  findPublication,
  listPublicationEvents,
  loadPublicationReplayEvidence,
  markRunFailure,
};

// 本文件由 server/db.js 物理拆分而来，函数体未改动，仅调整文件归属。
const { pool, crypto, fs, path, DATA_DIR, DEFAULT_FEE_SETTINGS } = require('./connection');
const { uid, round, bulkInsert, hashPwd, safeEqual, verifyPwd, hashString } = require('./util');
const { loadUsers } = require('./users');
const { computeNavAttribution, computeNavHistoryTotals, buildNavPerformance, intervalHasGap } = require('../services/navAttribution');
const requestTiming = require('../services/requestTiming');
const navFastPath = require('../domain/navFastPath');
const navReplayRepository = require('../repositories/navReplayRepository');

// 2026-12-28 Item 01：净值写入拒绝与路径结构化聚合计数（只存稳定码与匿名规模档，不存账号/金额）
const navWriteMetrics = {
  savedFast: 0,
  savedFull: 0,
  savedManual: 0,
  skippedProtected: 0,
  rejectedProtectedLocked: 0,
  rejectedVersionConflict: 0,
  rejectedBasisPrecheck: 0,
  rejectedBasisFull: 0,
  rejectedConcurrentSerialization: 0,
  rejectedConcurrentDeadlock: 0,
  fastPathFallbackReasons: {},
};

function recordNavFallbackReason(reason) {
  const key = String(reason || 'unknown');
  navWriteMetrics.fastPathFallbackReasons[key] = (navWriteMetrics.fastPathFallbackReasons[key] || 0) + 1;
}

function getNavWriteDiagnostics() {
  return {
    ...navWriteMetrics,
    fastPathFallbackReasons: { ...navWriteMetrics.fastPathFallbackReasons },
  };
}

function resetNavWriteDiagnosticsForTest() {
  navWriteMetrics.savedFast = 0;
  navWriteMetrics.savedFull = 0;
  navWriteMetrics.savedManual = 0;
  navWriteMetrics.skippedProtected = 0;
  navWriteMetrics.rejectedProtectedLocked = 0;
  navWriteMetrics.rejectedVersionConflict = 0;
  navWriteMetrics.rejectedBasisPrecheck = 0;
  navWriteMetrics.rejectedBasisFull = 0;
  navWriteMetrics.rejectedConcurrentSerialization = 0;
  navWriteMetrics.rejectedConcurrentDeadlock = 0;
  navWriteMetrics.fastPathFallbackReasons = {};
}
const classifyCode = require('../../public/js/code-classify');
const NavMath = require('../../public/shared/nav-math');
const CoreDate = require('../../public/shared/core-date');
const { loadCashState } = require('../services/accountCash');
const { resolveEffectivePrices, marketOf, priceKey, subjectLookupKey, PRIVATE_SOURCES, codeVariants } = require('../services/effectivePrice');
const priceRepository = require('../repositories/effectivePriceRepository');
const { withTransaction } = require('./transaction');
const { ACCOUNT_SCOPED_TABLES, ACCOUNT_METADATA_TABLE, listAccountScopedTables, findAccountNameLeftovers } = require('./accountScopedTables');

// 按唯一键去重：同 key 只保留最后一条（前序被后序覆盖，与旧版逐条 INSERT 的覆盖语义一致）。
// 批量 INSERT + ON CONFLICT DO UPDATE 遇重复唯一键会报 "cannot affect row a second time"，写入前必须先归一。
function dedupeByKey(rows, key) {
  const seen = new Map();
  for (const r of rows) {
    if (r == null) continue;
    const k = String(r[key] == null ? '' : r[key]);
    seen.set(k, r);
  }
  return Array.from(seen.values());
}

// 保存前统一证券代码；对已知“六位误识别港股”同时修正市场属性，避免无效 A 股代码进入行情任务。
function normalizeSecurityRow(row) {
  if (!row) return row;
  const rawCode = String(row.code == null ? '' : row.code).trim();
  const code = classifyCode.normalizeCode(rawCode, row.name);
  const info = classifyCode(code, row.name);
  const cleanedRaw = rawCode.toUpperCase().replace(/\.(SH|SZ|BJ|HK|US)$/i, '').replace(/^(SH|SZ|BJ|HK|US)/i, '');
  const correctedHkAlias = /^\d{6}$/.test(cleanedRaw) && /^\d{5}$/.test(String(code || '')) && info && info.isHK;
  if (!correctedHkAlias) return { ...row, code };
  return { ...row, code, type: info.type, market: info.marketLabel || '港股', subtype: info.subtype, quote_currency: 'HKD', quoteCurrency: 'HKD' };
}

async function readAccountConsistently(reader, username, accountName) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const result = await reader(username, accountName, client);
    await client.query('COMMIT');
    return result;
  } catch (e) { await client.query('ROLLBACK'); throw e; }
  finally { client.release(); }
}

// 账户估值统一入口：同一批 effectivePrice 同时决定持仓显示价、持仓市值与总资产。
// 不允许总资产与归因各自选价，也不允许浏览器自报价格成为正常证券的估值权威。
// 汇率证据：只有市场汇率库（market.fx_rates）里确实有可用汇率才算“已确认”。
// accounts.hk_rate 是账户默认值（默认 0.868），它只能当兜底显示，不能让估值变成完整。
function resolveHkRateEvidence(row) {
  const fxRate = Number(row && row.fx_rate);
  const accountRate = Number(row && row.account_hk_rate);
  const fallback = accountRate > 0 ? accountRate : Number(row && row.hk_rate);
  const confirmed = fxRate > 0;
  const rawFetchedAt = row && row.fx_fetched_at;
  let hkRateFetchedAt = null;
  if (rawFetchedAt) {
    const fetched = new Date(rawFetchedAt);
    hkRateFetchedAt = Number.isFinite(fetched.getTime()) ? fetched.toISOString() : String(rawFetchedAt);
  }
  return {
    hkRate: confirmed ? fxRate : (fallback > 0 ? fallback : 0.868),
    hkRateConfirmed: confirmed,
    hkRateSource: confirmed ? 'market_fx' : 'account_default',
    hkRateDate: (row && row.fx_rate_date) || null,
    hkRateFetchedAt,
  };
}

async function applyUnifiedValuation({ username, accountName, positions, query, hkRate, hkRateConfirmed, asOf }) {
  const list = Array.isArray(positions) ? positions : [];
  const held = list.filter(position => position && position.code && Number(position.quantity) > 0);
  const subjects = held.map(position => ({
    code: position.code,
    name: position.name,
    market: position.market,
    subtype: position.subtype,
    instrumentId: position.instrument_id || null,
    quoteCurrency: position.quoteCurrency || position.quote_currency,
  }));
  const resolved = await resolveEffectivePrices({
    username, accountName, asOf, query, mode: 'current',
    subjects,
  });
  const rate = Number(hkRate) > 0 ? Number(hkRate) : null;
  const missingByKey = new Map();
  const resolvedMissingKeys = new Set();
  for (const item of (resolved.missing || [])) {
    if (!item) continue;
    if (item.key) {
      missingByKey.set(item.key, item);
      resolvedMissingKeys.add(item.key);
    }
    if (item.code) {
      const codeKey = priceKey(item.market, item.code);
      missingByKey.set(codeKey, item);
      resolvedMissingKeys.add(codeKey);
    }
  }
  let marketValue = 0;
  let unpricedCodes = [];
  let missingFxCodes = [];
  for (const position of list) {
    const code = String(position.code || '');
    // 同一账户可能同时持有 6 位 A 股与补零同形港股，或同码股票与指数（000001 平安银行 vs 上证指数），
    // 必须使用与 resolveEffectivePrices 同源的 subjectLookupKey 查价，禁止互相覆盖。
    const lookupKey = code ? subjectLookupKey({
      code: position.code,
      name: position.name,
      market: position.market,
      subtype: position.subtype,
      instrumentId: position.instrument_id || null,
      quoteCurrency: position.quoteCurrency || position.quote_currency,
    }, subjects) : '';
    const priceRow = code ? resolved.prices.get(lookupKey) : null;
    const missingRow = !priceRow && code ? (missingByKey.get(lookupKey) || null) : null;
    const quantity = Number(position.quantity) || 0;
    if (!priceRow && quantity > 0) {
      // 没有统一价格时不得继续对外返回旧持仓价：那等于给同一证券留了第二套正式价格，
      // 导出/比例计算会直接把它当成有效市值。价格字段留空并标明缺失原因。
      position.price = null;
      position.priceKind = 'missing';
      position.priceQuality = null;
      position.priceIsFinal = false;
      position.priceTradeDate = null;
      position.closeConfirmationStatus = null;
      position.priceQuoteAt = null;
      position.priceSource = null;
      position.priceCanonicalCode = null;
      position.priceExchange = null;
      position.priceLabelCorrected = false;
      position.priceMissingReason = missingRow && missingRow.reason ? missingRow.reason : null;
    }
    if (priceRow) {
      // 兼容响应语义：positions[].price 统一映射为同批 effectivePrice，并附质量与日期。
      position.price = priceRow.price;
      position.priceKind = priceRow.priceKind;
      position.priceQuality = priceRow.quality;
      position.priceIsFinal = priceRow.isFinal === true;
      position.priceTradeDate = priceRow.tradeDate;
      position.closeConfirmationStatus = priceRow.closeConfirmationStatus;
      position.priceQuoteAt = priceRow.quoteAt;
      position.priceSource = priceRow.sourceRef;
      position.priceCanonicalCode = priceRow.canonicalCode || null;
      position.priceExchange = priceRow.verifiedExchange || null;
      position.priceLabelCorrected = Boolean(priceRow.labelCorrected);
      position.priceMissingReason = null;
    }
    if (!(quantity > 0)) continue; // 零数量持仓不需要当前价格，缺价不能阻断当前资产
    if (!priceRow) {
      // F-06：已由 resolveEffectivePrices 登记在 resolved.missing 的同一持仓不再重复计入 unpricedCodes，避免 missingCount 双倍统计。
      if (!resolvedMissingKeys.has(lookupKey)) unpricedCodes.push(code);
      continue;
    }
    const isHk = classifyCode.isHkMarketOrSubtype(position) || priceRow.currency === 'HKD';
    if (isHk && !rate) { missingFxCodes.push(code); continue; }
    marketValue += priceRow.price * quantity * (isHk ? rate : 1);
  }
  unpricedCodes = [...new Set(unpricedCodes)];
  missingFxCodes = [...new Set(missingFxCodes)];
  const reasonCodes = new Set(resolved.status.reasonCodes);
  if (unpricedCodes.length) reasonCodes.add('position_price_missing');
  if (missingFxCodes.length) reasonCodes.add('position_fx_missing');
  const needsHkRate = list.some(position => Number(position.quantity) > 0 &&
    (classifyCode.isHkMarketOrSubtype(position) || String(position.quoteCurrency || position.quote_currency || '').toUpperCase() === 'HKD'));
  // 没有可核实的港币汇率时不能用 0.868 之类的固定值生成“完整”资产。
  if (needsHkRate && hkRateConfirmed === false) reasonCodes.add('fx_rate_fallback');
  const complete = resolved.status.complete && unpricedCodes.length === 0 && missingFxCodes.length === 0 &&
    !(needsHkRate && hkRateConfirmed === false);
  return {
    marketValue,
    rate,
    valuation: {
      asOf: resolved.asOf,
      revision: resolved.revision,
      policyVersion: resolved.policyVersion,
      complete,
      partial: !complete,
      confirmed: resolved.status.confirmed,
      candidate: resolved.status.candidate,
      // 退市债固定价属于本账户的有效当前估值，单独计数，不能混入市场收盘价。
      manualDelisted: resolved.status.manualDelisted,
      unverified: resolved.status.unverified,
      stale: resolved.status.stale,
      // 有价格但资格不可信（如仅有历史账户价、导入派生价）单独计数，页面才能解释“为什么估值不完整”。
      untrustedCount: resolved.status.untrusted,
      untrustedCodes: resolved.status.untrustedCodes || [],
      missingCount: resolved.status.missingCount + unpricedCodes.length + missingFxCodes.length,
      expectedCloseDates: resolved.status.expectedCloseDates,
      reasonCodes: [...reasonCodes],
      missing: resolved.missing.concat(
        unpricedCodes.map(code => ({ code, reason: 'position_price_missing' })),
        missingFxCodes.map(code => ({ code, reason: 'position_fx_missing' }))
      ),
      conflicts: resolved.conflicts,
      prices: Object.fromEntries([...resolved.prices.entries()].map(([code, row]) => [code, {
        price: row.price, currency: row.currency, priceKind: row.priceKind, tradeDate: row.tradeDate,
        quoteAt: row.quoteAt, quality: row.quality, sourceRef: row.sourceRef, revision: row.revision,
        // 单只证券自己的市场与预期收盘日：说明逐只缺口时不能拿其它市场的日期代替。
        market: row.market, expectedCloseDate: row.expectedCloseDate,
        closeConfirmationStatus: row.closeConfirmationStatus,
      }])),
    },
  };
}
async function loadAccountData(username, accountName) {
  return readAccountConsistently(loadAccountDataInSession, username, accountName);
}
async function loadAccountDataInSession(username, accountName, client, options = {}) {
  // 12.3 C：系统净值写入只需基础事实与统一估值；归因、历史汇总与业绩由候选日路径统一计算，避免重复工作。
  const includeDerived = options.includeDerived !== false;
  const { rows: positions } = await client.query(
    'SELECT id, code, name, price::float8 AS price, quantity::float8 AS quantity, cost::float8 AS cost, type, market, subtype, note, instrument_id FROM positions WHERE username=$1 AND account_name=$2',
    [username, accountName]
  );
  const { rows: trades } = await client.query(
    `SELECT id, date, created_at, to_char(trade_date_d, 'YYYY-MM-DD') AS trade_date, executed_at, import_batch_id,
            code, name, direction, price::float8 AS price, quantity::float8 AS quantity,
            amount::float8 AS amount, quote_currency, fx_rate_to_cny::float8 AS fx_rate_to_cny,
            amount_cny::float8 AS amount_cny, currency_status, type, market, subtype, note,
            commission::float8 AS commission, stamp_tax::float8 AS stamp_tax,
            transfer_fee::float8 AS transfer_fee, other_fee::float8 AS other_fee
       FROM trades WHERE username=$1 AND account_name=$2`,
    [username, accountName]
  );
  const { rows: navHistory } = await client.query(
    `SELECT to_char(nh.nav_date, 'YYYY-MM-DD') AS date, nh.nav::float8 AS nav, nh.total_asset::float8 AS "totalAsset", nh.invested::float8 AS invested,
            nh.snapshot_at, nh.hk_rate::float8 AS "hkRate",
            nh.cash_cny::float8 AS "cashCny", nh.market_value_cny::float8 AS "marketValueCny",
            nh.system_market_value_at_snapshot::float8 AS "systemMarketValueAtSnapshot",
            nh.broker_fx_rate::float8 AS "brokerFxRate",
            nh.snapshot_source AS "snapshotSource", nh.source_priority AS "sourcePriority",
            nh.import_batch_id AS "importBatchId", nh.calc_status AS "calcStatus",
            nh.diagnostics, nh.is_locked AS "isLocked", nh.input_hash AS "inputHash"
       FROM nav_history nh
      WHERE nh.username=$1 AND nh.account_name=$2 ORDER BY nh.nav_date`,
    [username, accountName]
  );
  const { rows: positionSnapshots } = await client.query(
    `SELECT snapshot_id AS "snapshotId", snapshot_date AS "snapshotDate", instrument_code AS code,
            quantity::float8 AS quantity, price::float8 AS price, quote_currency AS "quoteCurrency",
            fx_rate_to_cny::float8 AS "fxRateToCny", market_value_cny::float8 AS "marketValueCny", source
       FROM nav_position_snapshots
      WHERE username=$1 AND account_name=$2
      ORDER BY snapshot_date, snapshot_id, instrument_code`,
    [username, accountName]
  );
  const { rows: cashFlows } = await client.query(
    `SELECT id, date::text, created_at, amount::float8 AS amount, note, flow_type, origin, status,
       amount_cny::float8 AS amount_cny, currency, settled_at, event_key, anchor_date::text,
       source_ref, quality_status, calculation_version, evidence, revision, instrument_id
       FROM cash_flows WHERE username=$1 AND account_name=$2`,
    [username, accountName]
  );
  await require('../services/cashFlowIdentity').attachCashFlowIdentity(cashFlows, client.query.bind(client));
  // 2026-08-03 架构整改（报告 3.1/3.3）：结构化表是唯一权威来源。
  // - 不再从 account_data JSON 恢复 totalAsset/cashBase/cash/fundRecord/feeSettings（JSON 退出日常读取）；
  // - 指数历史只读结构化表，表空即空，不再读旧 JSON 且读取接口绝不写库；
  // - 持仓/交易/净值/现金流四表同时为空时返回空（用户主动清空是真实结果，禁止 JSON 还魂）。
  var result = { positions, trades, navHistory, cashFlows, positionSnapshots, cash: 0, hkRate: 0.868, cashBase: 0, indexHistory: [], feeSettings: null,
    authoritativeTotalAsset: null, authoritativePositionValue: null, authoritativeCash: null, authoritativeInvested: null,
    totalAssetSource: null, anchorImportDate: null };
  // 账户元数据（期初本金/汇率/税费设置/乐观锁版本）：唯一来源 accounts 表 + account_data.version
  try {
    const { rows: am } = await client.query(
      `SELECT a.cash_base::float8 AS cash_base,
              COALESCE(fx.rate::float8, a.hk_rate::float8) AS hk_rate,
              fx.rate::float8 AS fx_rate,
              fx.rate_date::text AS fx_rate_date,
              fx.fetched_at AS fx_fetched_at,
              a.hk_rate::float8 AS account_hk_rate,
              a.fee_settings, a.cash_income_policy, a.cash_income_state
         FROM accounts a
         LEFT JOIN LATERAL (
           SELECT rate, rate_date, fetched_at FROM market.fx_rates
            WHERE base_currency='HKD' AND quote_currency='CNY'
              AND rate_date <= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date
            ORDER BY rate_date DESC, fetched_at DESC LIMIT 1
         ) fx ON TRUE
        WHERE a.username=$1 AND a.account_name=$2`,
      [username, accountName]
    );
    if (am[0]) {
      result.cashIncomePolicy = am[0].cash_income_policy;
      result.cashIncomeState = am[0].cash_income_state;
      if (typeof am[0].cash_base === 'number') result.cashBase = am[0].cash_base;
      const hkEvidence = resolveHkRateEvidence(am[0]);
      result.hkRate = hkEvidence.hkRate;
      result.hkRateConfirmed = hkEvidence.hkRateConfirmed;
      result.hkRateSource = hkEvidence.hkRateSource;
      result.hkRateDate = hkEvidence.hkRateDate;
      result.hkRateFetchedAt = hkEvidence.hkRateFetchedAt;
      if (am[0].fee_settings && typeof am[0].fee_settings === 'object') result.feeSettings = am[0].fee_settings;
    }
  } catch (e) { console.warn('[loadAccountData] accounts 元数据读取失败:', e.message); }
  try {
    const { rows: v } = await client.query('SELECT version, pos_version, trade_version, nav_version, cashflow_version FROM account_data WHERE username=$1 AND account_name=$2', [username, accountName]);
    if (v[0]) {
      if (typeof v[0].version === 'number') result.version = v[0].version;
      // 数据集级版本号：前端保存时带回来做逐数据集校验（8.2 并发验收）
      result.posVersion = v[0].pos_version || 0;
      result.tradeVersion = v[0].trade_version || 0;
      result.navVersion = v[0].nav_version || 0;
      result.cashflowVersion = v[0].cashflow_version || 0;
    }
  } catch (e) { console.warn('[loadAccountData] 版本号读取失败:', e.message); }
  // 指数历史：只读结构化表（读取接口不产生任何写库副作用）
  result.indexHistory = includeDerived ? await loadIndexPoints(username, accountName, client) : [];
  // 总资产快照：结构化来源（nav_history 最近一条的 total_asset），不再从 JSON 恢复（报告 5 矩阵：
  // 总资产不作为第二份业务事实长期保存；前端行情刷新后会按持仓现值重算 TOTAL_ASSET 覆盖）
  if (navHistory.length > 0 && navHistory[navHistory.length - 1].totalAsset != null) {
    result.totalAsset = navHistory[navHistory.length - 1].totalAsset;
  }
  const todayCn = CoreDate.todayInZone('Asia/Shanghai');
  const cashState = NavMath.cashAt(result, todayCn);
  const ledgerCash = cashState.value;
  Object.assign(result, { cash: ledgerCash, cashConfirmed: cashState.cashConfirmed,
    cashEstimatedDelta: cashState.cashEstimatedDelta, cashIncludesEstimates: cashState.cashIncludesEstimates,
    cashDataIncomplete: cashState.incomplete });
  // 当前系统持仓总值用于归因：页面显示的是最新行情，不能把旧净值快照当作当前总资产。
  // 2026-11-15 统一估值：市值只由同批 effectivePrice 决定，positions.price 不再是估值权威。
  const valuationResult = await applyUnifiedValuation({
    username, accountName, positions, query: client.query.bind(client), hkRate: result.hkRate,
    hkRateConfirmed: result.hkRateConfirmed === true, asOf: todayCn,
  });
  const systemPositionValue = valuationResult.marketValue;
  const systemTotalAsset = systemPositionValue + ledgerCash;
  result.valuation = valuationResult.valuation;
  // 方案 8.2：totalAsset 只承载“完整总资产”，估值不完整时必须为空；
  // 可用的部分金额单独放 totalAssetPartial，并保留缺口清单。
  // 这样任何调用方（页面、导出、比例计算）都不可能把部分金额当成完整资产继续用。
  result.totalAssetComplete = valuationResult.valuation.complete;
  result.totalAsset = valuationResult.valuation.complete ? systemTotalAsset : null;
  result.totalAssetPartial = valuationResult.valuation.complete ? null : systemTotalAsset;

  // 权威券商导入锚点：持仓数量仍来自 positions；现金从导入余额续算，持仓市值次日起切回系统绝对值。
  // 这里只使用 snapshot_source=imported 的最新一条；旧快照不参与，避免把遗留数据误当锚点。
  const anchor = cashState.anchor;
  if (anchor && anchor.marketValueCny != null && anchor.systemMarketValueAtSnapshot != null &&
      Number.isFinite(Number(anchor.marketValueCny)) && Number.isFinite(Number(anchor.systemMarketValueAtSnapshot))) {
    const effectiveCash = ledgerCash;
    const isImportDay = String(anchor.date).slice(0, 10) === todayCn;
    // 导入当天保留券商持仓总值；从下一天开始完全使用系统按当前价格、数量和汇率计算的持仓市值。
    // 券商与系统在导入时点的差异只用于审计/首日浮框说明，不再作为固定差额续算。
    const effectivePosition = isImportDay ? Number(anchor.marketValueCny) : systemPositionValue;
    const effectiveInvested = NavMath.investedAt(navHistory, cashFlows, result.cashBase, todayCn);
    result.cash = effectiveCash;
    result.authoritativeCash = effectiveCash;
    result.authoritativePositionValue = effectivePosition;
    result.authoritativeTotalAsset = effectiveCash + effectivePosition;
    result.authoritativeInvested = effectiveInvested;
    // 账户总资产对外读取也切到同一权威口径，避免页面初始化阶段短暂使用旧 nav_history.total_asset。
    // 导入当天持仓市值来自券商精确事实，因此即使系统取价不完整，这一天的总资产仍然是完整的。
    if (isImportDay || valuationResult.valuation.complete) {
      result.totalAsset = result.authoritativeTotalAsset;
      result.totalAssetComplete = true;
      result.totalAssetPartial = null;
    } else {
      result.totalAsset = null;
      result.totalAssetPartial = result.authoritativeTotalAsset;
    }
    result.totalAssetSource = isImportDay ? 'broker_exact' : 'system_calculated';
    result.anchorImportDate = anchor.date;
  }
  if (includeDerived) {
    try {
      const attributionTotal = result.authoritativeTotalAsset != null
        ? result.authoritativeTotalAsset
        : systemTotalAsset;
      result.navAttribution = await computeNavAttribution(username, accountName, result, attributionTotal, client.query.bind(client));
    } catch (e) {
      // 归因失败不能中断读取，但必须留下可诊断原因（不是静默兜底）。
      console.warn('[loadAccountData] 归因计算失败:', e.message);
      result.navAttribution = { complete: false, reason: 'attribution_unavailable', detail: e.message };
    }
    try {
      result.navReturnTotals = await computeNavHistoryTotals(username, accountName, result, client.query.bind(client));
      result.performanceHistory = await buildNavPerformance(result, result.navReturnTotals);
    } catch (e) {
      result.navReturnTotals = {};
      result.performanceHistory = result.navHistory.map(n => ({ ...n, nav: null, totalAsset: null,
        dayChange: null, basisStatus: 'nav_basis_unavailable' }));
    }
  }
  return result;
}

// 首页轻量账户摘要：只读取当前持仓、最新净值和现金汇总，不读取交易明细/净值历史/指数历史，
// 也不触发行情、估值或归因计算。进入持仓管理时仍使用上面的完整 loadAccountData。
async function loadAccountSummary(username, accountName) {
  return readAccountConsistently(loadAccountSummaryInSession, username, accountName);
}
async function loadAccountSummaryInSession(username, accountName, client) {
  const [positionsResult, navResult, accountResult, versionResult, cashState] = [
    await client.query(
      'SELECT id, code, name, price::float8 AS price, quantity::float8 AS quantity, cost::float8 AS cost, type, market, subtype, note, instrument_id FROM positions WHERE username=$1 AND account_name=$2',
      [username, accountName]
    ),
    await client.query(
      `SELECT to_char(nav_date, 'YYYY-MM-DD') AS date, nav::float8 AS nav, total_asset::float8 AS "totalAsset", invested,
              hk_rate::float8 AS "hkRate", cash_cny::float8 AS "cashCny",
              snapshot_source AS "snapshotSource", is_locked AS "isLocked"
         FROM nav_history WHERE username=$1 AND account_name=$2
        ORDER BY nav_date DESC LIMIT 1`,
      [username, accountName]
    ),
    await client.query(
      `SELECT a.cash_base::float8 AS cash_base,
              COALESCE((SELECT rate::float8 FROM market.fx_rates
                          WHERE base_currency='HKD' AND quote_currency='CNY'
                            AND rate_date <= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date
                          ORDER BY rate_date DESC, fetched_at DESC LIMIT 1), a.hk_rate::float8) AS hk_rate,
              (SELECT rate::float8 FROM market.fx_rates
                WHERE base_currency='HKD' AND quote_currency='CNY'
                  AND rate_date <= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date
                ORDER BY rate_date DESC, fetched_at DESC LIMIT 1) AS fx_rate,
              (SELECT rate_date::text FROM market.fx_rates
                WHERE base_currency='HKD' AND quote_currency='CNY'
                  AND rate_date <= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date
                ORDER BY rate_date DESC, fetched_at DESC LIMIT 1) AS fx_rate_date,
              (SELECT fetched_at FROM market.fx_rates
                WHERE base_currency='HKD' AND quote_currency='CNY'
                  AND rate_date <= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date
                ORDER BY rate_date DESC, fetched_at DESC LIMIT 1) AS fx_fetched_at,
              a.broker, b.import_unit, a.cash_income_policy, a.cash_income_state
         FROM accounts a LEFT JOIN brokers b ON a.broker=b.code
        WHERE a.username=$1 AND a.account_name=$2`,
      [username, accountName]
    ),
    await client.query(
      'SELECT version, pos_version, trade_version, nav_version, cashflow_version FROM account_data WHERE username=$1 AND account_name=$2',
      [username, accountName]
    ),
    await loadCashState(username, accountName, client)
  ];
  const account = accountResult.rows[0] || {};
  const nav = navResult.rows[0] || {};
  const versions = versionResult.rows[0] || {};
  const cashBase = Number(account.cash_base) || 0;
  const hkEvidence = resolveHkRateEvidence(account);
  const hkRate = hkEvidence.hkRate;
  const hkRateConfirmed = hkEvidence.hkRateConfirmed;
  const hkRateSource = hkEvidence.hkRateSource;
  const hkRateDate = hkEvidence.hkRateDate;
  const hkRateFetchedAt = hkEvidence.hkRateFetchedAt;
  const cash = cashState.value;
  const today = CoreDate.todayInZone('Asia/Shanghai');
  const anchor = cashState.anchor;
  const isImportDay = anchor && anchor.date === today && anchor.marketValueCny != null;
  // 摘要与完整读取必须消费同一批 effectivePrice：同一证券、同一时点只有一个生效价格。
  const valuationResult = await applyUnifiedValuation({
    username, accountName, positions: positionsResult.rows, query: client.query.bind(client),
    hkRate, hkRateConfirmed, asOf: today,
  });
  const positionValue = valuationResult.marketValue;
  return {
    summary: true,
    positions: positionsResult.rows,
    trades: [],
    navHistory: [],
    cashFlows: [],
    positionSnapshots: [],
    indexHistory: [],
    cash,
    cashBase,
    hkRate,
    hkRateConfirmed,
    hkRateSource,
    hkRateDate,
    hkRateFetchedAt,
    // 与完整读取同一口径：不完整时 totalAsset 为空，部分金额进 totalAssetPartial。
    totalAsset: (isImportDay || valuationResult.valuation.complete)
      ? cash + (isImportDay ? Number(anchor.marketValueCny) : positionValue) : null,
    totalAssetPartial: (isImportDay || valuationResult.valuation.complete)
      ? null : cash + positionValue,
    totalAssetComplete: isImportDay ? true : valuationResult.valuation.complete,
    valuation: valuationResult.valuation,
    invested: cashState.invested,
    authoritativeInvested: anchor ? cashState.invested : null,
    authoritativeCash: anchor ? cash : null,
    anchorImportDate: anchor ? anchor.date : null,
    cashDataIncomplete: cashState.incomplete,
    cashConfirmed: cashState.cashConfirmed,
    cashEstimatedDelta: cashState.cashEstimatedDelta,
    cashIncludesEstimates: cashState.cashIncludesEstimates,
    cashIncomePolicy: account.cash_income_policy,
    cashIncomeState: account.cash_income_state,
    _broker: account.broker || 'other',
    _brokerImportUnit: account.import_unit || 'sheet',
    version: Number(versions.version) || 0,
    posVersion: Number(versions.pos_version) || 0,
    tradeVersion: Number(versions.trade_version) || 0,
    navVersion: Number(versions.nav_version) || 0,
    cashflowVersion: Number(versions.cashflow_version) || 0,
  };
}

// 按持仓身份（优先传完整对象 { id, code, name, market, subtype, type }）批量关联 core.instruments.instrument_id。
// F-01：复用 effectivePrice.buildInstrumentIndex/resolveSubjectIdentity 统一规则；
// 裸代码存在多个候选（如 000001.SZ 股票 vs 000001.SH 指数）且无唯一身份确认时一律返回 null，严禁取第一条。
async function buildInstrumentIdMap(items) {
  const map = new Map();
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  if (!list.length) return map;
  const isObjectMode = typeof list[0] === 'object';
  const codes = list.map(item => String(isObjectMode ? (item.code || '') : item).trim()).filter(Boolean);
  const uniqueCodes = [...new Set(codes)];
  if (!uniqueCodes.length) return map;
  try {
    const digitsList = [...new Set(uniqueCodes.map(c => c.replace(/\D/g, '')).filter(Boolean))];
    // 兼容港股 5 位/6 位补零候选查询
    for (const d of [...digitsList]) {
      if (d.length === 5) digitsList.push(d.padStart(6, '0'));
      if (d.length === 6 && d.startsWith('0')) digitsList.push(d.slice(-5));
    }
    const canonicalList = [...new Set(uniqueCodes.filter(c => /^\d{5,6}\.(SH|SZ|BJ|HK)$/i.test(c)).map(c => c.toUpperCase()))];
    const { rows } = await pool.query(
      `SELECT i.instrument_id, i.canonical_code, i.name, i.asset_class, i.market,
              i.exchange_code, i.currency_code,
              NULL::text AS source_code, NULL::text AS identifier_type, NULL::text AS identifier_value
         FROM core.instruments i
        WHERE upper(i.canonical_code) = ANY($1::text[])
           OR regexp_replace(i.canonical_code, '\\D', '', 'g') = ANY($2::text[])`,
      [canonicalList, [...new Set(digitsList)]]
    );
    const { buildInstrumentIndex, resolveSubjectIdentity } = require('../services/effectivePrice');
    const { isCrossScriptNamePair, loadTrustedCrossScriptAliases } = require('../services/securityIdentity');
    const instruments = buildInstrumentIndex(rows);
    if (!isObjectMode) {
      for (const c of uniqueCodes) {
        const upper = c.toUpperCase();
        const exact = instruments.filter(inst => inst.canonicalCode === upper);
        if (exact.length === 1) {
          map.set(c, exact[0].instrumentId);
          continue;
        }
        const digits = c.replace(/\D/g, '');
        const byDigits = instruments.filter(inst => inst.digits === digits);
        map.set(c, byDigits.length === 1 ? byDigits[0].instrumentId : null);
      }
      return map;
    }
    const aliasCache = new Map();
    for (let idx = 0; idx < list.length; idx++) {
      const item = list[idx];
      const key = item.id != null ? String(item.id) : `${String(item.code || '').trim()}#${idx}`;
      const code = String(item.code || '').trim();
      if (!code) { map.set(key, null); continue; }
      const assetClass = item.subtype === '可转债' ? 'convertible_bond'
        : (['ETF', 'LOF', '债券基金'].includes(item.subtype) ? 'fund'
          : (item.subtype === '指数' ? 'index'
            : (item.subtype === '股票' ? 'stock' : null)));
      const subject = {
        code,
        name: item.name || '',
        market: item.market,
        subtype: item.subtype,
        assetClass,
      };
      // F-11：若持仓名与同码主档构成纯英文 vs 汉字跨语种组合（如 07489.HK 岚图汽车），加载可信别名佐证。
      const corroboratedNames = [];
      if (subject.name) {
        const digits = code.replace(/\D/g, '');
        const padSet = new Set([digits]);
        if (digits.length === 5) padSet.add(digits.padStart(6, '0'));
        if (digits.length === 6 && digits.startsWith('0')) padSet.add(digits.slice(-5));
        for (const inst of instruments) {
          if (!padSet.has(inst.digits) || !isCrossScriptNamePair(subject.name, inst.name)) continue;
          const ck = inst.canonicalCode;
          if (!aliasCache.has(ck)) {
            aliasCache.set(ck, await loadTrustedCrossScriptAliases({ canonical_code: ck }, pool.query.bind(pool)));
          }
          corroboratedNames.push(...aliasCache.get(ck));
        }
      }
      const identity = resolveSubjectIdentity(subject, instruments, { corroboratedNames });
      map.set(key, identity && identity.verified && identity.instrumentId ? identity.instrumentId : null);
    }
  } catch (e) {
    // 映射失败不阻断保存（positions 仍可写 NULL），由每日回填补偿
  }
  return map;
}

// 单连接事务：DELETE+INSERT 全成功或全回滚，避免中途异常留下半成品数据
// 2026-08-03 架构整改（报告 3.5/8.2）：数据集级版本控制，替代"整包无条件覆盖"。
// - 前端保存时带回加载时的各数据集版本（datasetVersions）；服务端只写入版本一致的数据集，
//   版本落后（被后台任务/其他浏览器改过）的数据集跳过写入，保留库中较新数据 → 旧浏览器
//   保存持仓不会覆盖后台新净值；两个浏览器改不同数据集互不覆盖。
// - 未指定某数据集版本（旧客户端/测试）→ 允许写入该数据集（向后兼容）。
// - expectedVersion：账户级乐观锁（任何一次保存都要求与加载时一致，防整包并发互踩）。
async function saveAccountData(username, accountName, data, expectedVersion = null, datasetVersions = null, changedDatasets = null) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // account_id（不可变账户主键，四轮验收：新写入必须赋值，不允许空）
    const { rows: aRows } = await client.query(
      'SELECT id FROM accounts WHERE username=$1 AND account_name=$2', [username, accountName]
    );
    const accountId = aRows[0] ? aRows[0].id : null;
    // 去重：同一数据集内按唯一键只保留最后一条（旧版逐条 INSERT 遇重复会静默覆盖；
    // 批量 INSERT + ON CONFLICT DO UPDATE 遇重复唯一键会整条报错，故写入前先归一）。
    // positions/trades/cashFlows 按 id、navHistory 按 date，保留后出现的记录。
    data = Object.assign({}, data, {
      positions: dedupeByKey(data.positions || [], 'id').map(normalizeSecurityRow),
      trades: dedupeByKey(data.trades || [], 'id').map(normalizeSecurityRow),
      cashFlows: dedupeByKey(data.cashFlows || [], 'id'),
      navHistory: dedupeByKey(data.navHistory || [], 'date'),
    });
    // 读取当前各数据集版本
    const { rows: vrows } = await client.query(
      `SELECT COALESCE(pos_version,0) AS pv, COALESCE(trade_version,0) AS tv,
              COALESCE(nav_version,0) AS nv, COALESCE(cashflow_version,0) AS cv
         FROM account_data WHERE username=$1 AND account_name=$2 FOR UPDATE`,
      [username, accountName]
    );
    const base = vrows[0] || { pv: 0, tv: 0, nv: 0, cv: 0 };
    const req = datasetVersions || {};
    const asNum = function (x) { return (typeof x === 'number') ? x : (x == null ? null : Number(x)); };
    // 版本语义：undefined/null = 客户端未提供（兼容纯数据层调用/测试，允许写入）；
    // 提供了但落后于库中版本 = 该数据集被后台任务/其他浏览器更新过 → 跳过写入保留库中较新数据。
    const match = function (reqV, curV) { return reqV === undefined || reqV === null || asNum(reqV) === curV; };
    const allow = {
      positions: match(req.positions, base.pv),
      trades: match(req.trades, base.tv),
      navHistory: match(req.navHistory, base.nv),
      cashFlows: match(req.cashFlows, base.cv),
    };
    // changedDatasets：阶段一止损参数。提供时只允许写入声明的数据集（交集过滤版本匹配的结果）；
    // 未提供 → 400 拒绝（路由层兜底），但 db 层保留 null 兼容纯数据层调用/测试。
    if (changedDatasets !== null) {
      for (const k of Object.keys(allow)) {
        if (allow[k] && !changedDatasets.includes(k)) allow[k] = false;
      }
    }
    const skipped = [];
    for (const k of ['positions', 'trades', 'navHistory', 'cashFlows']) if (!allow[k]) skipped.push(k);

    // positions（P2-4：批量写入，原单条 INSERT 循环改为一次性批量）
    if (allow.positions) {
      // 价格不是客户端权威（合同 8.4）：已有持仓保留库内价格，只有本次真正新建的持仓才接受录入初始价。
      // 正常证券的当前估值由统一 effectivePrice 解析，客户端回传价既不能改写收盘事实也不能改写兼容缓存。
      const { rows: existingPriceRows } = await client.query(
        'SELECT id, price::float8 AS price FROM positions WHERE username=$1 AND account_name=$2',
        [username, accountName]
      );
      const priceById = new Map(existingPriceRows.map((row) => [String(row.id), Number(row.price)]));
      await client.query('DELETE FROM positions WHERE username=$1 AND account_name=$2', [username, accountName]);
      const posRows = data.positions || [];
      // 仓位对比：保存时按完整持仓身份（代码+名称+市场+类别）关联 instrument_id，严禁裸代码取第一条。
      const instIdMap = await buildInstrumentIdMap(posRows);
      await bulkInsert(client, 'positions',
        ['id', 'username', 'account_name', 'account_id', 'code', 'name', 'price', 'quantity', 'cost', 'type', 'market', 'subtype', 'note', 'instrument_id'],
        posRows,
        (p, idx) => {
          const keptPrice = priceById.has(String(p.id)) ? priceById.get(String(p.id)) : undefined;
          const normMarket = classifyCode.normalizeMarketLabel(p.market, p.subtype, p.code);
          const normSubtype = classifyCode.normalizeSubtype(p.subtype);
          const mapKey = p && p.id != null ? String(p.id) : `${String(p && p.code || '').trim()}#${idx}`;
          return [p.id, username, accountName, accountId, p.code || '', p.name || '',
            round(keptPrice === undefined ? p.price : keptPrice, 4), round(p.quantity, 4), round(p.cost, 4),
            p.type || '', normMarket, normSubtype, p.note || '', instIdMap.get(mapKey) || null];
        }
      );
    }
    // trades
    if (allow.trades) {
      await client.query('DELETE FROM trades WHERE username=$1 AND account_name=$2', [username, accountName]);
      await bulkInsert(client, 'trades',
        ['id', 'username', 'account_name', 'account_id', 'date', 'created_at', 'trade_date_d', 'executed_at', 'import_batch_id', 'code', 'name', 'direction', 'price', 'quantity', 'amount', 'quote_currency', 'fx_rate_to_cny', 'amount_cny', 'currency_status', 'type', 'market', 'subtype', 'note', 'commission', 'stamp_tax', 'transfer_fee', 'other_fee'],
        data.trades || [],
        (t) => {
          const price = round(t.price, 4);
          const quantity = round(t.quantity, 4);
          const direction = t.direction || 'buy';
          // amount 统一为 price×quantity（与 tradeLedger 校验一致）；open/adjust 保持原值
          let amount = round(t.amount, 4);
          if (direction !== 'open' && direction !== 'adjust') {
            amount = round(price * quantity, 4);
          }
          const normMarket = classifyCode.normalizeMarketLabel(t.market, t.subtype, t.code);
          const normSubtype = classifyCode.normalizeSubtype(t.subtype);
          const quoteCurrency = t.quote_currency || t.quoteCurrency || (normMarket === '港股' ? 'HKD' : 'CNY');
          const fxRate = quoteCurrency === 'CNY' ? 1 : (Number(t.fx_rate_to_cny || t.fxRateToCny) || null);
          const amountCny = quoteCurrency === 'CNY' ? amount : (Number(t.amount_cny || t.amountCny) || (fxRate ? amount * fxRate : null));
          const currencyStatus = amountCny != null && fxRate > 0 ? 'complete' : (quoteCurrency === 'CNY' ? 'complete' : 'needs_review');
          const rawTradeDate = String(t.trade_date || (t.date || '').slice(0, 10) || '').slice(0, 10);
          const tradeDateVal = /^\d{4}-\d{2}-\d{2}$/.test(rawTradeDate) ? rawTradeDate : null;
          return [t.id, username, accountName, accountId, t.date || '', t.created_at || '', tradeDateVal, t.executed_at || t.date || t.created_at || '', t.import_batch_id || null, t.code || '', t.name || '', direction, price, quantity, amount, quoteCurrency, fxRate, amountCny, currencyStatus, t.type || '', normMarket, normSubtype, t.note || '', round(t.commission, 4), round(t.stamp_tax, 4), round(t.transfer_fee, 4), round(t.other_fee, 4)];
        }
      );
    }
    // nav_history（snapshot_at 持久化，P0-3：同日现金流结算边界刷新后不丢）
    if (allow.navHistory) {
      // 权威券商导入行是不可被普通全量保存删除/降级的；保留锁定行，只重建系统来源行。
      const { rows: lockedNav } = await client.query(
        `SELECT to_char(nav_date, 'YYYY-MM-DD') AS date FROM nav_history
          WHERE username=$1 AND account_name=$2 AND is_locked=true AND source_priority >= 100`,
        [username, accountName]
      );
      const lockedDates = lockedNav.map((n) => n.date);
      if (lockedDates.length) {
        await client.query(
          'DELETE FROM nav_history WHERE username=$1 AND account_name=$2 AND NOT (nav_date = ANY($3::date[]))',
          [username, accountName, lockedDates]
        );
      } else {
        await client.query('DELETE FROM nav_history WHERE username=$1 AND account_name=$2', [username, accountName]);
      }
      await bulkInsert(client, 'nav_history',
        ['username', 'account_name', 'account_id', 'nav_date', 'nav', 'total_asset', 'invested', 'snapshot_at', 'hk_rate'],
        (data.navHistory || []).filter((n) => !lockedDates.includes(n.date)),
        (n) => [username, accountName, accountId, n.date || null, round(n.nav, 6), round(n.totalAsset, 2), (n.invested == null ? null : round(n.invested, 2)), n.snapshot_at || new Date().toISOString(), (n.hkRate != null && n.hkRate > 0) ? round(n.hkRate, 6) : ((n.hk_rate != null && n.hk_rate > 0) ? round(n.hk_rate, 6) : null)],
        'ON CONFLICT (username, account_name, nav_date) DO UPDATE SET nav = EXCLUDED.nav, total_asset = EXCLUDED.total_asset, invested = EXCLUDED.invested, snapshot_at = COALESCE(EXCLUDED.snapshot_at, nav_history.snapshot_at), hk_rate = EXCLUDED.hk_rate'
      );
    }
    // 普通整包保存只能管理手工外部资金，后台/导入事实受来源保护。
    if (allow.cashFlows) {
      const existing = (await client.query(
        'SELECT id,origin,flow_type FROM cash_flows WHERE username=$1 AND account_name=$2', [username,accountName]
      )).rows;
      const protectedIds = new Map(existing.filter(r => r.origin !== 'manual').map(r => [r.id,r]));
      const manual = (data.cashFlows || []).filter(c => {
        if (protectedIds.has(c.id)) {
          const original = protectedIds.get(c.id);
          if (c.origin === original.origin) return false; // 完整响应回传：保留数据库原行。
          throw Object.assign(new Error('不能通过普通保存覆盖自动或导入流水'), { status: 409 });
        }
        if (c.origin && c.origin !== 'manual') throw Object.assign(new Error('不能伪造现金流水来源'), { status: 400 });
        if (c.flow_type && c.flow_type !== 'external_transfer') throw Object.assign(new Error('收益流水须通过受控收益入口'), { status: 400 });
        if (c.status && c.status !== 'confirmed') throw Object.assign(new Error('不能通过普通保存更改流水状态'), { status: 400 });
        if (!CoreDate.normalizeBusinessDate(c.date) || !Number.isFinite(Number(c.amount))) throw Object.assign(new Error('无效的现金流水日期或金额'), { status: 400 });
        return true;
      });
      await client.query("DELETE FROM cash_flows WHERE username=$1 AND account_name=$2 AND origin='manual'", [username, accountName]);
      await bulkInsert(client, 'cash_flows',
        ['id', 'username', 'account_name', 'account_id', 'date', 'created_at', 'amount', 'note'], manual,
        c => [c.id || uid(), username, accountName, accountId, c.date, c.created_at || '', round(c.amount, 2), c.note || '']
      );
    }
    // account_data：业务数组已退出 JSON（整改后 JSON 仅作只读归档，不再参与业务读取/写入），
    // 仅维护版本号列（账户级 + 数据集级）与 updated_at。
    // 乐观锁（P1-3）：version 必填且已在路由层校验为整数；冲突抛 conflict 由路由返回 409。
    // 被跳过写入的数据集版本保持不变（保留库中较新数据），写入成功的数据集版本 +1。
    const up = await client.query(
      `UPDATE account_data
          SET updated_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS'),
              version=version+1,
              pos_version = CASE WHEN $3 THEN pos_version+1 ELSE pos_version END,
              trade_version = CASE WHEN $4 THEN trade_version+1 ELSE trade_version END,
              nav_version = CASE WHEN $5 THEN nav_version+1 ELSE nav_version END,
              cashflow_version = CASE WHEN $6 THEN cashflow_version+1 ELSE cashflow_version END
        WHERE username=$1 AND account_name=$2 AND version=$7`,
      [username, accountName, !!allow.positions, !!allow.trades, !!allow.navHistory, !!allow.cashFlows, expectedVersion]
    );
    if (up.rowCount === 0) {
      const ex = await client.query('SELECT 1 FROM account_data WHERE username=$1 AND account_name=$2', [username, accountName]);
      if (ex.rowCount > 0) throw Object.assign(new Error('数据已在其他位置被修改，请刷新页面后重试'), { conflict: true });
      // 新账户首次保存：行尚不存在，插入初版（前端首存带 version=0，UPDATE 命中 0 行后走此分支）
      await client.query(
        `INSERT INTO account_data (username, account_name, data, version, updated_at,
            pos_version, trade_version, nav_version, cashflow_version)
         VALUES ($1,$2,'{}',1,to_char(now(),'YYYY-MM-DD HH24:MI:SS'),
            CASE WHEN $3 THEN 1 ELSE 0 END, CASE WHEN $4 THEN 1 ELSE 0 END,
            CASE WHEN $5 THEN 1 ELSE 0 END, CASE WHEN $6 THEN 1 ELSE 0 END)
         ON CONFLICT (username, account_name) DO UPDATE
           SET updated_at=EXCLUDED.updated_at, version=account_data.version+1,
               pos_version = CASE WHEN $3 THEN account_data.pos_version+1 ELSE account_data.pos_version END,
               trade_version = CASE WHEN $4 THEN account_data.trade_version+1 ELSE account_data.trade_version END,
               nav_version = CASE WHEN $5 THEN account_data.nav_version+1 ELSE account_data.nav_version END,
               cashflow_version = CASE WHEN $6 THEN account_data.cashflow_version+1 ELSE account_data.cashflow_version END`,
        [username, accountName, !!allow.positions, !!allow.trades, !!allow.navHistory, !!allow.cashFlows]
      );
    }
    // P2-3：账户元数据（cash_base/hk_rate/fee_settings）结构化落库，作为唯一权威来源（JSON 不再兜底）
    // hk_rate_updated_at：首次插入=now()；仅当 hk_rate 值变化时更新（用户手动改汇率也算真实变更，迁移 039）。
    const deterministicAcctId = crypto.createHash('sha256').update(username + '\n' + accountName).digest('hex');
    // 重命名后的账户保留原 account_id；旧名称重新创建时，确定性 ID 可能仍被原账户占用，改用随机 ID。
    const { rows: idOwners } = await client.query(
      'SELECT username, account_name FROM accounts WHERE id=$1', [deterministicAcctId]
    );
    const acctId = idOwners[0] && (idOwners[0].username !== username || idOwners[0].account_name !== accountName)
      ? crypto.randomUUID()
      : deterministicAcctId;
    const { rows: fxRows } = await client.query(
      `SELECT rate::float8 AS rate FROM market.fx_rates
        WHERE base_currency='HKD' AND quote_currency='CNY'
          AND rate_date <= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date
        ORDER BY rate_date DESC, fetched_at DESC LIMIT 1`
    );
    const newHkRate = round((fxRows[0] && fxRows[0].rate) || data.hkRate || 0.868, 6);
    const feeSettingsJson = (data.feeSettings && typeof data.feeSettings === 'object') ? JSON.stringify(data.feeSettings) : null;
    await client.query(
      'INSERT INTO accounts (id, username, account_name, cash_base, hk_rate, fee_settings, version, updated_at, hk_rate_updated_at) VALUES ($1,$2,$3,$4,$5,$6,1,to_char(now(),\'YYYY-MM-DD HH24:MI:SS\'), now()) ON CONFLICT (username, account_name) DO UPDATE SET cash_base=EXCLUDED.cash_base, hk_rate=EXCLUDED.hk_rate, fee_settings=COALESCE(EXCLUDED.fee_settings, accounts.fee_settings), version=accounts.version+1, updated_at=EXCLUDED.updated_at, hk_rate_updated_at=CASE WHEN EXCLUDED.hk_rate IS DISTINCT FROM accounts.hk_rate THEN now() ELSE accounts.hk_rate_updated_at END',
      [acctId, username, accountName, round(data.cashBase || 0, 2), newHkRate, feeSettingsJson]
    );
    const { rows: vr } = await client.query(
      'SELECT version, pos_version, trade_version, nav_version, cashflow_version FROM account_data WHERE username=$1 AND account_name=$2',
      [username, accountName]
    );
    await client.query('COMMIT');
    // 返回账户新版本 + 四个数据集新版本号（前端保存成功后同步更新，避免二次保存误报冲突 P0-1）
    const v = vr[0] || {};
    return {
      version: v.version || 1,
      posVersion: v.pos_version || 0,
      tradeVersion: v.trade_version || 0,
      navVersion: v.nav_version || 0,
      cashflowVersion: v.cashflow_version || 0,
      skipped: skipped // 被跳过（保留库中较新）的数据集
    };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

// ====== 每日收盘价 ======

async function saveDailyPrices(username, accountName, date, prices, options = {}) {
  const normalizedDate = date instanceof Date
    ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(date)
    : String(date || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalizedDate)) throw new Error('收盘价日期必须是 YYYY-MM-DD');
  // options.client：调用方的受控事务连接（日价与兼容持仓价必须同事务提交）。
  // 未传事务连接时也启用短事务，保证并发写确认价能持有同券同日咨询锁并复核已提交价格。
  return withTransaction(async runner => {
    const { rows: aRows } = await runner.query(
      'SELECT id FROM accounts WHERE username=$1 AND account_name=$2', [username, accountName]
    );
    const accountId = aRows[0] ? aRows[0].id : null;
    const prepared = [];
    const lockKeys = new Map();
    for (const p of (prices || [])) {
      if (!p || !p.code) continue;
      // 证据由服务端产出：来源白名单、是否终盘、质量分级都不接受浏览器自证。
      const quality = p.quality || options.quality || 'candidate';
      const isFinal = p.is_final !== undefined ? p.is_final
        : (p.isFinal !== undefined ? p.isFinal : (options.isFinal === undefined ? null : options.isFinal));
      const source = p.source || options.source || null;
      const market = priceRepository.dailyPriceMarket(p.market || options.market || null, p.code);
      const isSharedConfirmed = quality === 'confirmed' && isFinal === true
        && !PRIVATE_SOURCES.includes(String(source || '')) && Number(p.price) > 0;
      const variants = isSharedConfirmed ? codeVariants(p.code, market === 'HK') : null;
      const hkDigits = isSharedConfirmed && market === 'HK' ? String(p.code).replace(/\D/g, '') : '';
      const lockCode = isSharedConfirmed
        ? (market === 'HK' && hkDigits ? hkDigits.replace(/^0+/, '').padStart(5, '0') : String(p.code).trim())
        : null;
      if (isSharedConfirmed) {
        lockKeys.set(`${market}|${lockCode}|${normalizedDate}`, { market, lockCode });
      }
      prepared.push({ p, quality, isFinal, source, market, isSharedConfirmed, variants });
    }
    // 固定顺序加锁，防止多只证券并发写入交叉等待死锁。
    for (const key of Array.from(lockKeys.keys()).sort()) {
      const { market, lockCode } = lockKeys.get(key);
      await runner.query(
        'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',
        [`daily_price_confirm:${market}`, `${lockCode}|${normalizedDate}`],
      );
    }
    const results = [];
    for (const item of prepared) {
      const { p, quality, isFinal, source, market, isSharedConfirmed, variants } = item;
      let priceToWrite = round(p.price, 4);
      let sourceToWrite = source;
      let quoteAtToWrite = p.quote_at || p.quoteAt || options.quoteAt || null;
      let evidenceToWrite = p.evidence || options.evidence || {};
      if (isSharedConfirmed) {
        const { rows: existingConfirmed } = await runner.query(
          `SELECT price::float8 AS price, source, quote_at, evidence
             FROM daily_prices
            WHERE price_date = $3::date AND market = $4 AND code = ANY($5::text[])
              AND quality = 'confirmed' AND is_final = true AND price > 0
              AND COALESCE(source, '') <> ALL($6::text[])
              AND NOT (username = $1 AND account_name = $2 AND code = $7)
            ORDER BY quote_at ASC NULLS LAST, revision ASC
            LIMIT 1`,
          [username, accountName, normalizedDate, market, variants, PRIVATE_SOURCES, p.code],
        );
        if (existingConfirmed.length > 0) {
          const shared = existingConfirmed[0];
          priceToWrite = round(shared.price, 4);
          sourceToWrite = shared.source || source;
          quoteAtToWrite = shared.quote_at || quoteAtToWrite;
          const sharedEvidence = shared.evidence && typeof shared.evidence === 'object' ? shared.evidence : {};
          evidenceToWrite = {
            ...sharedEvidence,
            businessDate: normalizedDate,
            price_adjust: 'none',
            reusedFromConfirmedClose: true,
          };
        }
      }
      const result = await priceRepository.upsertDailyPrice([{
        username,
        accountName,
        accountId,
        date: normalizedDate,
        code: p.code,
        name: p.name || '',
        price: priceToWrite,
        source: sourceToWrite,
        quoteAt: quoteAtToWrite,
        isFinal,
        quality,
        // 市场必须随行落库：港股 00001 与 A 股 000001 同形，缺市场就会串价。
        market,
        evidence: evidenceToWrite,
      }], runner);
      results.push({ code: p.code, written: result.rowCount > 0, revision: result.rows[0] ? result.rows[0].revision : null });
    }
    // 2026-12-29 F-03：历史收盘价更正/补写时合并最早影响日入持久化重算队列
    if (accountId && results.some(r => r.written) && normalizedDate < CoreDate.todayInZone('Asia/Shanghai')) {
      await runner.query('SAVEPOINT daily_price_replay_enqueue').catch(() => {});
      try {
        await navReplayRepository.enqueueEarliestReplay({
          accountId,
          username,
          accountName,
          earliestDate: normalizedDate,
          reason: 'daily_price_correction',
        }, runner);
        await runner.query('RELEASE SAVEPOINT daily_price_replay_enqueue').catch(() => {});
      } catch (_) {
        await runner.query('ROLLBACK TO SAVEPOINT daily_price_replay_enqueue').catch(() => {});
      }
    }
    return results;
  }, { tx: options.client });
}

// 已确认收盘价的过渡兼容缓存：只回写同账户当前持有证券的兼容持仓价，不作为另一套权威。
// 人工/退市估值与非当日价格不在此覆盖范围内（收盘任务本身不会为它们产出已确认日价）。
async function syncConfirmedCloseToPositions(username, accountName, date, options = {}) {
  const normalizedDate = String(date || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalizedDate)) return { updated: 0 };
  const runner = options.client || pool;
  const { rows } = await runner.query(
    `UPDATE positions p
        SET price = d.price
       FROM daily_prices d
      WHERE p.username = $1 AND p.account_name = $2
        AND d.username = $1 AND d.account_name = $2
        AND d.price_date = $3::date AND d.code = p.code
        AND d.quality = 'confirmed' AND d.is_final = true AND d.price > 0
        -- 市场必须与持仓身份一致：A 股 000001 与港股 00001 同形，只按代码会把另一市场的价格写上。
        -- market 非空（默认 'UNKNOWN'），身份不明（UNKNOWN）的行不得回写任何持仓——失败关闭，保留缺口。
        AND COALESCE(d.market, '') = (CASE WHEN COALESCE(p.market, '') = '港股' OR COALESCE(p.subtype, '') = '港股' OR length(COALESCE(p.code, '')) = 5 THEN 'HK' ELSE 'CN' END)
        AND p.quantity > 0
        AND ($4::text[] IS NULL OR p.code = ANY($4::text[]))
      RETURNING p.code, p.price::float8 AS price`,
    [username, accountName, normalizedDate, options.codes || null]
  );
  // 兼容持仓价变化必须计入持仓数据集版本：否则旧页面带着旧 pos_version 全量保存，
  // 会把刚同步的收盘价覆盖回旧值。语句与仓储 bumpPositionVersion 一致，
  // 但这里直接执行以避免 db 层反向 require 仓储造成的循环依赖。
  if (rows.length) {
    await runner.query(
      `INSERT INTO account_data (username, account_name, data, version, pos_version)
       VALUES ($1,$2,'{}',0,0)
       ON CONFLICT (username, account_name) DO UPDATE
         SET pos_version = account_data.pos_version + 1, version = account_data.version + 1`,
      [username, accountName]
    );
  }
  return { updated: rows.length, codes: rows.map(row => row.code) };
}

async function loadDailyPrices(username, accountName, date) {
  const { rows } = await pool.query(
    'SELECT code, name, price::float8 AS price FROM daily_prices WHERE username=$1 AND account_name=$2 AND price_date=$3::date',
    [username, accountName, date]
  );
  return rows;
}

// 幂等写入单条净值快照（回填/重算/后台快照用）：冲突则覆盖 nav / total_asset / invested
// 2026-08-03 整改：写入后提升 nav_version（后台任务与前端保存共用同一版本机制，
// 后台新增净值后，旧浏览器保存持仓时 nav_version 不匹配 → 该数据集被跳过，不再覆盖后台新净值）
// 2026-08-03 阻断修复：写 nav_history 与 nav_version+1 必须在**同一事务**内，
// 否则第一步成功第二步失败时净值已写入但版本未涨 → 旧客户端保存仍可覆盖后台数据（版本失真）。
async function upsertNav(username, accountName, rec, fromDate = null, expectedVersion = null, bumpVersion = false) {
  // F-11：可选操作标识写入当日净值诊断字段，供断网后的回执核对确认“是否就是本次提交”。
  const receiptToken = (rec && typeof rec.receiptToken === 'string' && /^[A-Za-z0-9._:-]{8,80}$/.test(rec.receiptToken))
    ? rec.receiptToken : null;
  const receiptDelta = Boolean(rec && rec.receiptDelta === true);
  const client = await requestTiming.measure('navDbConnect', () => pool.connect());
  let calcPath = rec && rec.calculationMode === 'manual' ? 'manual' : 'full';
  let fastPathFallbackReason = null;
  try {
    await client.query(rec.calculationMode === 'system' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ' : 'BEGIN');
    // F-11（第四轮）：精简回执必须在保存事务内快照（版本号 + 本次写入的净值行），
    // 不能在 COMMIT 后再查询，否则其他窗口/后台任务并发修改时会混入不属于本次提交的数据。
    const readReceiptInTransaction = async (status) => {
      const versionResult = await client.query(
        'SELECT version, pos_version, trade_version, nav_version, cashflow_version FROM account_data WHERE username=$1 AND account_name=$2',
        [username, accountName]
      );
      const rowResult = await client.query(
        `SELECT to_char(nav_date, 'YYYY-MM-DD') AS date, nav::float8 AS nav, total_asset::float8 AS "totalAsset",
                invested::float8 AS invested, hk_rate::float8 AS "hkRate", snapshot_at, snapshot_source AS "snapshotSource",
                source_priority AS "sourcePriority", is_locked AS "isLocked", calc_status AS "calcStatus", diagnostics
           FROM nav_history WHERE username=$1 AND account_name=$2 AND nav_date=$3::date LIMIT 1`,
        [username, accountName, rec.date]
      );
      const v = versionResult.rows[0] || {};
      return {
        status,
        date: rec.date,
        versions: {
          version: Number(v.version) || 0,
          posVersion: Number(v.pos_version) || 0,
          tradeVersion: Number(v.trade_version) || 0,
          navVersion: Number(v.nav_version) || 0,
          cashflowVersion: Number(v.cashflow_version) || 0,
        },
        row: rowResult.rows[0] || null,
      };
    };
    const todayStr = CoreDate.todayInZone('Asia/Shanghai');
    if (rec.calculationMode === 'system' && rec.date > todayStr) {
      const error = new Error('自动净值目标日不能晚于上海当日'); error.status = 400; throw error;
    }
    // 2026-12-28 Item 01：所有净值写入统一先锁定账户行（与交易账本同一顶层锁序），并单列锁等待耗时
    const { rows: aRows } = await requestTiming.measure('navLockWait', () => client.query(
      'SELECT id, cash_income_policy FROM accounts WHERE username=$1 AND account_name=$2 FOR UPDATE',
      [username, accountName]
    ));
    const accountId = aRows[0] ? aRows[0].id : null;
    // 快照边界由服务端统一生成，客户端时间只作兼容输入，避免同日现金流边界漂移。
    const serverSnapshotAt = rec && rec.snapshotSource === 'imported' && rec.snapshot_at
      ? rec.snapshot_at
      : new Date().toISOString();
    const isImportWrite = rec && (rec.snapshotSource === 'imported' || rec.source === 'imported');
    // 权威券商导入日不可被普通行情刷新/手动记录覆盖。
    // 导入接口直接写入 snapshot_source=imported、source_priority=100、is_locked=true；
    // 这里拦住所有旧的 PUT /nav/:date、后台快照和重放写入，避免导入后又回到系统估值。
    const protectedRow = async (date) => {
      if (!date) return null;
      const { rows } = await client.query(
        `SELECT source_priority AS "sourcePriority", is_locked AS "isLocked"
           FROM nav_history WHERE username=$1 AND account_name=$2 AND nav_date=$3::date FOR UPDATE`,
        [username, accountName, date]
      );
      const row = rows[0];
      return row && (row.isLocked === true || row.isLocked === 't') && Number(row.sourcePriority || 0) >= 100 ? row : null;
    };
    if (fromDate && fromDate !== rec.date && !isImportWrite && await protectedRow(fromDate)) {
      navWriteMetrics.rejectedProtectedLocked += 1;
      const e = new Error('券商导入快照已锁定，不能修改日期或覆盖');
      e.status = 409; e.code = 'NAV_PROTECTED_LOCKED';
      throw e;
    }
    if (!isImportWrite && await protectedRow(rec.date)) {
      // 视为幂等跳过：调用方无需因为行情刷新失败而中断整条刷新链路。
      navWriteMetrics.skippedProtected += 1;
      const receipt = bumpVersion ? await readReceiptInTransaction('skipped_protected') : null;
      await client.query('COMMIT');
      return { skipped: true, protected: true, calcPath: 'skipped_protected', receipt };
    }
    // 乐观锁（2026-08-04 并发验收）：版本不一致 → 409，防多窗口后写覆盖先写。
    // FOR UPDATE 行锁：两窗口同时记录净值时第一个锁行，第二个阻塞后读到新版本 → 409（2026-08-04 第三轮修复）
    let navDirtyFrom = null;
    await requestTiming.measure('navVersionCheck', async () => {
      if (expectedVersion != null && expectedVersion !== '') {
        const ev = Number(expectedVersion);
        if (Number.isFinite(ev)) {
          const { rows: vrows } = await client.query(
            'SELECT COALESCE(version,0) AS v, nav_dirty_from FROM account_data WHERE username=$1 AND account_name=$2 FOR UPDATE',
            [username, accountName]
          );
          const cur = vrows[0] ? Number(vrows[0].v) : 0;
          navDirtyFrom = vrows[0] ? vrows[0].nav_dirty_from : null;
          if (cur !== ev) {
            navWriteMetrics.rejectedVersionConflict += 1;
            const e = new Error('数据已在其他窗口被修改，请刷新页面后重试');
            e.status = 409; e.code = 'VERSION_CONFLICT';
            throw e;
          }
        }
      } else {
        const { rows: vrows } = await client.query(
          'SELECT nav_dirty_from FROM account_data WHERE username=$1 AND account_name=$2',
          [username, accountName]
        );
        navDirtyFrom = vrows[0] ? vrows[0].nav_dirty_from : null;
      }
    });
    let homepageBasis = null;
    let canonicalPerformance = null;
    let savedTotals = null;
    let savedNavInfo = null;
    let savedNavAttribution = null;
    let historyBasisFingerprint = null;
    let verifiedPrevBasis = null;
    if (rec.calculationMode === 'system') {
      const input = await requestTiming.measure('navBaseRead', () =>
        loadAccountDataInSession(username, accountName, client, { includeDerived: false })
      );

      // 2026-12-28 Item 01：确定性前检——仅在原权威算法必然拒绝时提前返回相同业务码，跳过全历史重建
      const precheck = navFastPath.evaluateDeterministicReject({ rec, input, today: todayStr });
      if (precheck.reject) {
        navWriteMetrics.rejectedBasisPrecheck += 1;
        calcPath = 'precheck_reject';
        const error = new Error('首页资产基准不完整，未写入净值：' + (precheck.reason || 'valuation_incomplete'));
        error.code = 'NAV_BASIS_INCOMPLETE';
        error.status = 409;
        error.reasons = precheck.detailReasons;
        throw error;
      }

      // 2026-12-29 F-01：计算目标日前全部历史输入（收盘价/汇率/净值/交易/现金流/锚点）的确定性指纹
      if (rec.date === todayStr) {
        try {
          const [dpRes, fxRes] = await Promise.all([
            client.query(
              `SELECT price_date, code, market, price, quality, is_final, revision
                 FROM daily_prices
                WHERE username=$1 AND account_name=$2 AND price_date < $3::date`,
              [username, accountName, todayStr]
            ),
            client.query(
              `SELECT rate_date, 'HKDCNY' AS pair, rate::float8 AS rate, true AS is_final
                 FROM market.fx_rates
                WHERE base_currency='HKD' AND quote_currency='CNY' AND rate_date < $1::date`,
              [todayStr]
            ),
          ]);
          historyBasisFingerprint = navFastPath.computeHistoryBasisFingerprint({
            input,
            dailyPrices: dpRes.rows || [],
            fxRates: fxRes.rows || [],
            beforeDate: todayStr,
          });
        } catch (_) {
          historyBasisFingerprint = null;
        }
      }

      // 2026-12-28 Item 06 + 2026-12-29 F-01：当日快路径资格判定（强制验证历史基准指纹匹配）
      let usedFastPath = false;
      const allowFastPath = receiptDelta || !bumpVersion;
      if (allowFastPath) {
        let isQuarantined = false;
        let hasPendingQueue = Boolean(navDirtyFrom);
        if (accountId && !hasPendingQueue) {
          try {
            const [qEntry, quarantined] = await Promise.all([
              navReplayRepository.readReplayQueueEntry(accountId, client),
              navReplayRepository.isAccountQuarantined(accountId, client),
            ]);
            isQuarantined = Boolean(quarantined);
            if (qEntry && qEntry.status !== 'completed') hasPendingQueue = true;
          } catch (_) {
            // 隔离表尚未迁移或测试桩无表时保守回退完整算法
            hasPendingQueue = true;
          }
        }
        const fpCheck = navFastPath.canUseTodayFastPath({
          rec,
          fromDate,
          input,
          today: todayStr,
          hasPendingDirty: hasPendingQueue,
          isQuarantined,
          currentHistoryFingerprint: historyBasisFingerprint,
        });
        if (fpCheck.eligible) {
          const fastResult = await requestTiming.measure('navCalcFast', async () => {
            const candidate = { ...rec, date: todayStr, snapshot_at: serverSnapshotAt };
            const gap = await intervalHasGap(input, fpCheck.previous, candidate);
            return navFastPath.computeTodayFastPathNav({
              previous: fpCheck.previous,
              currentTotal: fpCheck.currentTotal,
              input,
              today: todayStr,
              serverSnapshotAt,
              intervalHasGapResult: gap,
            });
          });
          if (fastResult.ok) {
            usedFastPath = true;
            calcPath = 'fast';
            const calculated = fastResult.row;
            verifiedPrevBasis = {
              date: fpCheck.previous.date,
              nav: fpCheck.previous.nav,
              totalAsset: fpCheck.previous.totalAsset,
              snapshot_at: fpCheck.previous.snapshot_at || null,
            };
            rec = {
              ...rec,
              nav: calculated.nav,
              totalAsset: calculated.totalAsset,
              invested: calculated.invested,
              hkRate: input.hkRate,
            };
            savedNavInfo = {
              date: rec.date,
              nav: rec.nav,
              totalAsset: rec.totalAsset,
              invested: rec.invested,
              hkRate: rec.hkRate != null && rec.hkRate > 0 ? rec.hkRate : null,
              valuationComplete: input.valuation ? input.valuation.complete !== false : null,
              totalAssetComplete: input.totalAssetComplete === true,
              valuationAsOf: input.valuation ? input.valuation.asOf || null : null,
            };
            homepageBasis = calculated.basis;
            if (homepageBasis) {
              homepageBasis.positions = input.positions.map(p => ({ code: p.code, quantity: p.quantity, price: p.price, market: p.market, subtype: p.subtype }));
              homepageBasis.cash = input.cash;
              homepageBasis.hkRate = input.hkRate;
            }
          } else {
            fastPathFallbackReason = fastResult.reason;
            recordNavFallbackReason(fastResult.reason);
          }
        } else {
          fastPathFallbackReason = fpCheck.reason;
          recordNavFallbackReason(fpCheck.reason);
        }
      }

      if (!usedFastPath) {
        calcPath = 'full';
        await requestTiming.measure('navCalcFull', async () => {
          // 首条净值判定：账户在目标日之前没有任何净值记录。旧写法用「库里一条净值都没有」判断，
          // 导致重算账户首日（该日记录已存在）时永远拿不到初始基准而报 missing_nav_basis。
          const hasEarlierNav = input.navHistory.some(n => String(n.date instanceof Date ? CoreDate.dateInZone(n.date, 'Asia/Shanghai') : n.date).slice(0, 10) < rec.date);
          const candidate = { ...rec, snapshot_at: serverSnapshotAt,
            diagnostics: { homepageBasis: { initial: !hasEarlierNav } } };
          input.navHistory = input.navHistory.filter(n => n.date !== rec.date).concat(candidate);
          const totals = await computeNavHistoryTotals(username, accountName, input, client.query.bind(client));
          savedTotals = totals;
          const performance = await buildNavPerformance(input, totals, { requireLive: false });
          canonicalPerformance = performance;
          const calculated = performance.find(n => n.date === rec.date);
          if (!(calculated?.nav > 0) || calculated.totalAsset == null) {
            navWriteMetrics.rejectedBasisFull += 1;
            const error = new Error('首页资产基准不完整，未写入净值：' + (calculated?.basisStatus || 'missing_nav_basis'));
            error.code = 'NAV_BASIS_INCOMPLETE'; error.status = 409;
            throw error;
          }
          rec = { ...rec, nav: calculated.nav, totalAsset: calculated.totalAsset,
            invested: NavMath.investedAt(input.navHistory, input.cashFlows, input.cashBase, rec.date),
            hkRate: rec.date === todayStr ? input.hkRate : rec.hkRate };
          savedNavInfo = { date: rec.date, nav: rec.nav, totalAsset: rec.totalAsset, invested: rec.invested,
            hkRate: rec.hkRate != null && rec.hkRate > 0 ? rec.hkRate : null,
            valuationComplete: input.valuation ? input.valuation.complete !== false : null,
            totalAssetComplete: input.totalAssetComplete === true,
            valuationAsOf: input.valuation ? input.valuation.asOf || null : null };
          homepageBasis = calculated.basis;
          if (homepageBasis && rec.date === todayStr) {
            homepageBasis.positions = input.positions.map(p => ({ code: p.code, quantity: p.quantity, price: p.price, market: p.market, subtype: p.subtype }));
            homepageBasis.cash = input.cash;
            homepageBasis.hkRate = input.hkRate;
            if (homepageBasis.previousDate && Number(homepageBasis.previousNav) > 0 && Number(homepageBasis.previousTotalAsset) > 0) {
              const prevPerfRow = performance.find(p => navFastPath.dateText(p.date) === navFastPath.dateText(homepageBasis.previousDate));
              verifiedPrevBasis = {
                date: navFastPath.dateText(homepageBasis.previousDate),
                nav: Number(homepageBasis.previousNav),
                totalAsset: Number(homepageBasis.previousTotalAsset),
                snapshot_at: (prevPerfRow && prevPerfRow.snapshot_at) || null,
              };
            }
          }
        });
      }

      // #327：精简回执复用本事务已加载的 input 与估值证据计算归因，避免前端保存成功后把今日盈亏清空成“未就绪”。
      // 改日期时先排除旧日期 fromDate 并按日期升序排列；历史日编辑不得拿历史 totalAsset 冒充当日最新总资产。
      if (bumpVersion) {
        await requestTiming.measure('navAttribution', async () => {
          try {
            const updatedCandidate = {
              ...rec,
              snapshot_at: serverSnapshotAt,
              diagnostics: homepageBasis ? { homepageBasis } : {},
            };
            const sortedHistory = input.navHistory
              .filter(n => n.date !== rec.date && (!fromDate || n.date !== fromDate))
              .concat(updatedCandidate)
              .sort((a, b) => String(a.date).localeCompare(String(b.date)));
            const latestNavRow = sortedHistory[sortedHistory.length - 1];
            const attributionInput = { ...input, navHistory: sortedHistory };
            const useLiveAuthoritative = latestNavRow
              && latestNavRow.date === todayStr
              && rec.date === latestNavRow.date
              && attributionInput.authoritativeTotalAsset != null;
            const attributionTotal = useLiveAuthoritative
              ? attributionInput.authoritativeTotalAsset
              : (latestNavRow ? latestNavRow.totalAsset : rec.totalAsset);
            savedNavAttribution = await computeNavAttribution(username, accountName, attributionInput, attributionTotal, client.query.bind(client));
          } catch (attrErr) {
            console.warn('[upsertNav] 事务内归因计算失败:', attrErr.message);
            savedNavAttribution = { complete: false, reason: 'attribution_refresh_failed' };
          }
        });
      }
    }
    await requestTiming.measure('navWrite', async () => {
      // 修改记录日期（2026-08-04 阻断修复）：先删除旧日期，防止"改日期后新旧两条并存"
      if (fromDate && fromDate !== rec.date) {
        await client.query(
          'DELETE FROM nav_history WHERE username=$1 AND account_name=$2 AND nav_date=$3::date',
          [username, accountName, fromDate]
        );
      }
      await client.query(
        'INSERT INTO nav_history (username, account_name, account_id, nav_date, nav, total_asset, invested, snapshot_at, hk_rate) VALUES ($1,$2,$3,$4::date,$5,$6,$7,$8,$9) ' +
        'ON CONFLICT (username, account_name, nav_date) DO UPDATE SET nav = EXCLUDED.nav, total_asset = EXCLUDED.total_asset, invested = EXCLUDED.invested, snapshot_at = COALESCE(EXCLUDED.snapshot_at, nav_history.snapshot_at), hk_rate = EXCLUDED.hk_rate',
        [username, accountName, accountId, rec.date, round(rec.nav, 6), round(rec.totalAsset, 2), (rec.invested == null ? null : round(rec.invested, 2)), serverSnapshotAt, (rec.hkRate != null && rec.hkRate > 0) ? round(rec.hkRate, 6) : null]
      );
      // F-11：任何写入都必须先清除上一条操作的 receiptToken，只保留本次操作自己的标识；
      // 否则别的窗口/后台重算改写过记录后，旧标识仍会让断网核对误认成本次保存成功。
      if (homepageBasis) {
        const diagPatch = { homepageBasis };
        if (receiptToken) diagPatch.receiptToken = receiptToken;
        if (historyBasisFingerprint && verifiedPrevBasis) {
          diagPatch.historyBasisFingerprint = historyBasisFingerprint;
          diagPatch.verifiedPrev = verifiedPrevBasis;
        }
        await client.query(`UPDATE nav_history SET diagnostics=((((COALESCE(diagnostics,'{}'::jsonb)-'manualNavOverride')-'receiptToken')-'historyBasisFingerprint')-'verifiedPrev')||$4::jsonb
        WHERE username=$1 AND account_name=$2 AND nav_date=$3::date`,
        [username, accountName, rec.date, JSON.stringify(diagPatch)]);
      }
      if (rec.calculationMode === 'manual') await client.query(`UPDATE nav_history SET
        diagnostics=((COALESCE(diagnostics,'{}'::jsonb)-'homepageBasis')-'receiptToken')||$4::jsonb
        WHERE username=$1 AND account_name=$2 AND nav_date=$3::date`,
      [username, accountName, rec.date, JSON.stringify(receiptToken ? { manualNavOverride: true, receiptToken } : { manualNavOverride: true })]);
      if (!homepageBasis && rec.calculationMode !== 'manual') {
        await client.query(`UPDATE nav_history SET diagnostics=(COALESCE(diagnostics,'{}'::jsonb)-'receiptToken')||$4::jsonb
          WHERE username=$1 AND account_name=$2 AND nav_date=$3::date`,
        [username, accountName, rec.date, JSON.stringify(receiptToken ? { receiptToken } : {})]);
      }
      if(aRows[0]?.cash_income_policy?.enabled && !isImportWrite) {
        const input=await require('../services/accountCash').loadCashInputs(username,accountName,client);
        const anchor=NavMath.selectCashAnchor(input.navHistory,rec.date);
        if(anchor) {
          const income=round(input.cashFlows.filter(f=>f.origin==='system' && NavMath.isEffectiveFlow(f) && f.date>anchor.date && f.date<=rec.date)
            .reduce((sum,f)=>sum+Number(f.amount),0),2);
          await client.query(`UPDATE nav_history SET diagnostics=COALESCE(diagnostics,'{}'::jsonb)||$4::jsonb,
            calc_status='estimated' WHERE username=$1 AND account_name=$2 AND nav_date=$3::date`,
            [username,accountName,rec.date,JSON.stringify({cashIncomeBaseAsset:round(rec.totalAsset-income,2),cashIncomeApplied:income,
              cashIncomeVersion:'cash-income-v1',cashIncomeIncludesEstimates:true,brokerReconciled:false})]);
        }
      }
      // 2026-12-28 Item 09：手工改净值或改日期时合并最早影响日入重算队列（取新旧日期较早者）
      if (accountId && (rec.calculationMode === 'manual' || (fromDate && fromDate !== rec.date))) {
        const earliest = fromDate && fromDate < rec.date ? fromDate : rec.date;
        if (earliest < todayStr) {
          await client.query(
            'SAVEPOINT nav_replay_enqueue'
          ).catch(() => {});
          try {
            await navReplayRepository.enqueueEarliestReplay({
              accountId,
              username,
              accountName,
              earliestDate: earliest,
              reason: fromDate && fromDate !== rec.date ? 'manual_nav_date_move' : 'manual_nav_edit',
            }, client);
            await client.query('RELEASE SAVEPOINT nav_replay_enqueue').catch(() => {});
          } catch (_) {
            await client.query('ROLLBACK TO SAVEPOINT nav_replay_enqueue').catch(() => {});
          }
        }
      }
      // bumpVersion：仅前端主动保存净值时提升总版本（并发乐观锁基准）；
      // 后台任务（replayNav/navSnapshot）只提升 nav_version，靠数据集级版本防旧快照覆盖前端保存
      await client.query(
        bumpVersion
          ? `INSERT INTO account_data (username, account_name, data, version, nav_version)
             VALUES ($1,$2,'{}',0,1)
             ON CONFLICT (username, account_name)
             DO UPDATE SET nav_version = account_data.nav_version + 1, version = account_data.version + 1`
          : `INSERT INTO account_data (username, account_name, data, version, nav_version)
             VALUES ($1,$2,'{}',0,1)
             ON CONFLICT (username, account_name)
             DO UPDATE SET nav_version = account_data.nav_version + 1`,
        [username, accountName]
      );
    });
    const receipt = bumpVersion ? await readReceiptInTransaction('saved') : null;
    await requestTiming.measure('navCommit', () => client.query('COMMIT'));
    if (calcPath === 'fast') navWriteMetrics.savedFast += 1;
    else if (calcPath === 'manual') navWriteMetrics.savedManual += 1;
    else navWriteMetrics.savedFull += 1;
    if (canonicalPerformance || savedNavInfo || receipt) {
      return {
        performanceHistory: canonicalPerformance,
        navReturnTotals: savedTotals,
        savedNavInfo,
        navAttribution: savedNavAttribution,
        receipt,
        calcPath,
        fastPathFallbackReason,
      };
    }
  } catch (e) {
    await client.query('ROLLBACK');
    if (rec.calculationMode === 'system' && ['40001', '40P01'].includes(e.code)) {
      if (e.code === '40001') navWriteMetrics.rejectedConcurrentSerialization += 1;
      else navWriteMetrics.rejectedConcurrentDeadlock += 1;
      e.status = 409;
      e.code = 'NAV_CONCURRENT_CONFLICT';
      e.message = '净值输入已并发变化，请刷新后重试';
    }
    throw e;
  } finally {
    client.release();
  }
}

// ====== 历史净值备份/还原/清理（2026-08-03 架构整改：只写 nav_history 表，不再双写 JSON） ======
// 整改前（0.4.3.0）曾做"表 + JSONB 双写"以防页面从 JSON 兜底读回旧数据；本次 loadAccountData
// 已彻底移除 JSON 兜底（结构化表=唯一权威），JSON 双写不再必要，反而制造第二份业务事实（报告 3.2）。
// 所有净值写入统一提升 nav_version（后台任务/导入/还原/清理与前端保存共用同一版本机制，8.2 验收）。

// 读取当前实际生效的 navHistory（只读结构化表；表空即空，绝不读 JSON 归档）
async function readEffectiveNavHistory(username, accountName) {
  const { rows } = await pool.query(
    `SELECT to_char(nh.nav_date, 'YYYY-MM-DD') AS date, nh.nav::float8 AS nav, nh.total_asset::float8 AS "totalAsset", nh.invested::float8 AS invested,
            nh.snapshot_at, nh.hk_rate::float8 AS "hkRate",
            nh.cash_cny::float8 AS "cashCny", nh.market_value_cny::float8 AS "marketValueCny",
            nh.system_market_value_at_snapshot::float8 AS "systemMarketValueAtSnapshot",
            nh.broker_fx_rate::float8 AS "brokerFxRate", nh.snapshot_source AS "snapshotSource",
            nh.source_priority AS "sourcePriority", nh.import_batch_id AS "importBatchId",
            nh.calc_status AS "calcStatus", nh.diagnostics, nh.is_locked AS "isLocked", nh.input_hash AS "inputHash"
       FROM nav_history nh
      WHERE nh.username=$1 AND nh.account_name=$2 ORDER BY nh.nav_date`,
    [username, accountName]
  );
  return rows;
}

// F-11：还原/重放等批量写入不得继承历史操作标识，否则断网核对可能误把旧记录当成本次保存。
function stripNavReceiptToken(diagnostics) {
  if (!diagnostics || typeof diagnostics !== 'object') return {};
  const copy = Object.assign({}, diagnostics);
  delete copy.receiptToken;
  return copy;
}

// 事务内：写 nav_history 表（DELETE+INSERT）+ 提升 nav_version（使其他页面的旧快照不再覆盖）
// snapshot_at（同日现金流结算边界）随备份/还原保留（验收修复）
async function writeNavHistoryBoth(client, username, accountName, navs) {
  const { rows: aRows } = await client.query(
    'SELECT id FROM accounts WHERE username=$1 AND account_name=$2', [username, accountName]
  );
  const accountId = aRows[0] ? aRows[0].id : null;
  await client.query('DELETE FROM nav_history WHERE username=$1 AND account_name=$2', [username, accountName]);
  for (const n of navs) {
    await client.query(
      `INSERT INTO nav_history
        (username, account_name, account_id, nav_date, nav, total_asset, invested, snapshot_at, hk_rate,
         cash_cny, market_value_cny, system_market_value_at_snapshot, broker_fx_rate,
         snapshot_source, source_priority, import_batch_id, calc_status, diagnostics, is_locked, input_hash)
       VALUES ($1,$2,$3,$4::date,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
       ON CONFLICT (username, account_name, nav_date) DO UPDATE SET
         nav=EXCLUDED.nav, total_asset=EXCLUDED.total_asset, invested=EXCLUDED.invested,
         snapshot_at=COALESCE(EXCLUDED.snapshot_at, nav_history.snapshot_at), hk_rate=EXCLUDED.hk_rate,
         cash_cny=EXCLUDED.cash_cny, market_value_cny=EXCLUDED.market_value_cny,
         system_market_value_at_snapshot=EXCLUDED.system_market_value_at_snapshot,
         broker_fx_rate=EXCLUDED.broker_fx_rate, snapshot_source=EXCLUDED.snapshot_source,
         source_priority=EXCLUDED.source_priority, import_batch_id=EXCLUDED.import_batch_id,
         calc_status=EXCLUDED.calc_status, diagnostics=EXCLUDED.diagnostics,
         is_locked=EXCLUDED.is_locked, input_hash=EXCLUDED.input_hash`,
      [username, accountName, accountId, n.date, round(n.nav, 6), round(n.totalAsset, 2), (n.invested == null ? null : round(n.invested, 2)), n.snapshot_at || null,
        (n.hkRate != null && n.hkRate > 0) ? round(n.hkRate, 6) : null,
        n.cashCny == null ? null : round(n.cashCny, 2), n.marketValueCny == null ? null : round(n.marketValueCny, 2),
        n.systemMarketValueAtSnapshot == null ? null : round(n.systemMarketValueAtSnapshot, 2), n.brokerFxRate == null ? null : round(n.brokerFxRate, 6),
        n.snapshotSource || 'legacy', Number.isFinite(Number(n.sourcePriority)) ? Number(n.sourcePriority) : 10, n.importBatchId || null,
        n.calcStatus || 'complete', JSON.stringify(stripNavReceiptToken(n.diagnostics)), n.isLocked === true, n.inputHash || null]
    );
  }
  await client.query(
    `UPDATE account_data SET nav_version = nav_version + 1
      WHERE username=$1 AND account_name=$2`,
    [username, accountName]
  );
}

// 备份：把当前实际生效的 navHistory 快照到 nav_history_backup
// UPSERT 确保新账户（无 account_data 行）也能存；新行 version=0（不破坏前端首存 expectedVersion=0）
async function backupNavHistory(username, accountName) {
  const rows = await readEffectiveNavHistory(username, accountName);
  await pool.query(
    `INSERT INTO account_data (username, account_name, data, version, nav_history_backup, nav_history_backup_at)
     VALUES ($1,$2,'{}',0,$3::jsonb,now())
     ON CONFLICT (username, account_name)
     DO UPDATE SET nav_history_backup = EXCLUDED.nav_history_backup, nav_history_backup_at = now()`,
    [username, accountName, JSON.stringify(rows)]
  );
  return { ok: true, rows: rows.length };
}

// 还原：校验备份存在（NULL=从未备份）→ 写回 nav_history 表 → 提升 nav_version
// 空快照（0 条）是合法快照，应能还原为空历史，不误判为"没有备份"
async function restoreNavHistory(username, accountName) {
  const { rows: bk } = await pool.query(
    'SELECT nav_history_backup, nav_history_backup_at FROM account_data WHERE username=$1 AND account_name=$2',
    [username, accountName]
  );
  const backup = bk[0] ? bk[0].nav_history_backup : null;
  if (backup === null || backup === undefined) {
    throw Object.assign(new Error('当前账户没有备份，无法还原'), { status: 404 });
  }
  const backupArr = Array.isArray(backup) ? backup : [];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await writeNavHistoryBoth(client, username, accountName, backupArr);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally { client.release(); }
  return { ok: true, rows: backupArr.length, backupAt: bk[0] ? bk[0].nav_history_backup_at : null };
}

// 清理：keep-latest 删除除最近一天外全部记录；invested-only 清空投入本金（置 NULL）；
//       before-date 删除指定日期前（含）；均只操作 nav_history 表并提升 nav_version
async function clearNavHistory(username, accountName, mode, beforeDate) {
  const current = await readEffectiveNavHistory(username, accountName);
  let keep = current;
  if (mode === 'keep-latest') {
    const maxDate = current.reduce((m, n) => (n.date > m ? n.date : m), '');
    keep = maxDate ? current.filter(n => n.date === maxDate) : [];
  } else if (mode === 'invested-only') {
    keep = current.map(n => ({ ...n, invested: null }));
  } else if (mode === 'before-date' && beforeDate) {
    keep = current.filter(n => n.date > beforeDate);
  } else {
    throw Object.assign(new Error('不支持的模式（keep-latest / invested-only / before-date）'), { status: 400 });
  }
  const deleted = current.length - keep.length;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await writeNavHistoryBoth(client, username, accountName, keep);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally { client.release(); }
  return { ok: true, rows: deleted };
}

// ====== 指数历史（独立表，增量 upsert，避免 JSON 读写放大） ======

async function upsertIndexPoints(username, accountName, points) {
  const valid = (points || []).filter(p => p && p.date && p.name);
  if (valid.length === 0) return;
  const { rows: aRows } = await pool.query(
    'SELECT id FROM accounts WHERE username=$1 AND account_name=$2', [username, accountName]
  );
  const accountId = aRows[0] ? aRows[0].id : null;
  const dates = valid.map(p => p.date);
  const names = valid.map(p => p.name);
  const closes = valid.map(p => p.close || 0);
  // 批量 upsert：单次 SQL 完成全部写入（UNNEST 展开），替代逐条 INSERT 循环
  await pool.query(
    `INSERT INTO index_history (username, account_name, account_id, date, name, close)
     SELECT $1, $2, $3, d::date, n, c::numeric
     FROM UNNEST($4::text[], $5::text[], $6::numeric[]) AS t(d, n, c)
     ON CONFLICT (username, account_name, date, name) DO UPDATE SET close = EXCLUDED.close`,
    [username, accountName, accountId, dates, names, closes]
  );
}

async function loadIndexPoints(username, accountName, client = pool) {
  const { rows } = await client.query(
    'SELECT date, name, close::float8 AS close FROM index_history WHERE username=$1 AND account_name=$2 ORDER BY date',
    [username, accountName]
  );
  // 转换为 [{ date, 沪深300: close, ... }] 形状，与旧 indexHistory 快照一致
  const byDate = {};
  rows.forEach(function (r) {
    if (!byDate[r.date]) byDate[r.date] = { date: r.date };
    byDate[r.date][r.name] = r.close;
  });
  return Object.keys(byDate).sort().map(function (d) { return byDate[d]; });
}

// ====== P2-3：账户元数据表迁移与读写 ======
// 幂等：从 users.accounts JSON + account_data JSON 补全 accounts 表；ON CONFLICT DO NOTHING 不覆盖已有
// 2026-08-03 整改：只对 data_source_version<2 的账户补全（已归档账户不再从 JSON 读取元数据），
// 并补 fee_settings（税费设置结构化落库，JSON 退出运行时读取）。
async function migrateAccountsTable() {
  try {
    const users = await loadUsers();
    for (const [username, u] of Object.entries(users)) {
      for (const name of (u.accounts || [])) {
        let cashBase = 0, hkRate = 0.868, feeSettings = null;
        try {
          const { rows } = await pool.query(
            'SELECT data, data_source_version FROM account_data WHERE username=$1 AND account_name=$2',
            [username, name]
          );
          if (rows[0] && (rows[0].data_source_version == null || rows[0].data_source_version < 2)) {
            const d = JSON.parse(rows[0].data);
            if (typeof d.cashBase === 'number') cashBase = d.cashBase;
            if (typeof d.hkRate === 'number' && d.hkRate > 0) hkRate = d.hkRate;
            if (d.feeSettings && typeof d.feeSettings === 'object') feeSettings = JSON.stringify(d.feeSettings);
          }
        } catch (e) {}
        const acctId = crypto.createHash('sha256').update(username + '\n' + name).digest('hex');
        await pool.query(
          'INSERT INTO accounts (id, username, account_name, cash_base, hk_rate, fee_settings, version, updated_at) VALUES ($1,$2,$3,$4,$5,$6,1,to_char(now(),\'YYYY-MM-DD HH24:MI:SS\')) ON CONFLICT (username, account_name) DO NOTHING',
          [acctId, username, name, round(cashBase, 2), round(hkRate, 6), feeSettings]
        );
      }
    }
  } catch (e) { console.warn('[migrate] accounts 表迁移跳过:', e.message); }
}

// 读取账户元数据（结构化表优先；无则返回 null，由调用方回退 JSON）
async function getAccountMeta(username, accountName) {
  const { rows } = await pool.query(
    'SELECT cash_base::float8 AS cash_base, hk_rate::float8 AS hk_rate, version FROM accounts WHERE username=$1 AND account_name=$2',
    [username, accountName]
  );
  return rows[0] ? { cashBase: rows[0].cash_base, hkRate: rows[0].hk_rate, version: rows[0].version } : null;
}

// ====== 账户生命周期（2026-08-03 整改，报告 3.6/3.7/阶段四） ======
// 删除/重命名抽成 db 层函数（路由与测试共用真实事务，覆盖业务表 + 兼容 JSON + users.accounts 列表同步）。
// 之前删除只改列表、重命名靠"读旧存新"，均非原子且留孤立业务数据（重名账户复活）。

// 删除账户：单事务删除该账户允许删除的业务数据 + 账户元数据 + users.accounts 列表项。
// 遵循 Item 01/15：
// - 只删 operation='delete' 允许删除的表，不静默级联清除 event.stock_swap_settlements 等审计留存表；
// - 存在 pending 或无 account_id 的换股结算时拒绝删除（409），防止新同名账户继承旧记录；
// - 事务内通过同一 client 读写 users.accounts，禁止从池另取连接。
async function deleteAccountData(username, accountName) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const acctRes = await client.query(
      'SELECT id FROM accounts WHERE username=$1 AND account_name=$2 FOR UPDATE',
      [username, accountName]
    );
    const accountId = acctRes.rows[0] ? acctRes.rows[0].id : null;
    await client.query(
      'SELECT version FROM account_data WHERE username=$1 AND account_name=$2 FOR UPDATE',
      [username, accountName]
    );

    // 核对留存表的删除策略：存在未完成或缺少不可变 account_id 的换股结算时，阻止删除避免孤儿继承。
    const swapConflict = await client.query(
      `SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending_count,
              count(*) FILTER (WHERE account_id IS NULL)::int AS null_id_count
         FROM event.stock_swap_settlements
        WHERE username = $1
          AND ((account_id IS NOT NULL AND account_id = $3) OR (account_id IS NULL AND account_name = $2))`,
      [username, accountName, accountId]
    );
    const pendingCount = Number(swapConflict.rows[0] && swapConflict.rows[0].pending_count) || 0;
    const nullIdCount = Number(swapConflict.rows[0] && swapConflict.rows[0].null_id_count) || 0;
    if (pendingCount > 0 || nullIdCount > 0) {
      await client.query('ROLLBACK');
      const err = new Error(
        pendingCount > 0
          ? '该账户存在进行中的换股结算记录，请完成核对后再删除'
          : '该账户存在缺少不可变账户标识的历史换股结算记录，暂不支持直接删除'
      );
      err.status = 409;
      err.conflict = err.message;
      throw err;
    }

    const tables = await listAccountScopedTables(client, { operation: 'delete' });
    for (const { table, hasAccountId } of tables) {
      if (hasAccountId && accountId) {
        await client.query(
          `DELETE FROM ${table}
            WHERE username=$1
              AND ((account_id IS NOT NULL AND account_id=$3) OR (account_id IS NULL AND account_name=$2))`,
          [username, accountName, accountId]
        );
      } else {
        await client.query(`DELETE FROM ${table} WHERE username=$1 AND account_name=$2`, [username, accountName]);
      }
    }
    await client.query(`DELETE FROM ${ACCOUNT_METADATA_TABLE} WHERE username=$1 AND account_name=$2`, [username, accountName]);
    // 事务内同步 users.accounts 列表（移除被删账户名），禁止事务内再从池取连接。
    const userRow = await client.query('SELECT accounts FROM users WHERE username=$1 FOR UPDATE', [username]);
    if (userRow.rows[0]) {
      let acctList = [];
      try {
        const raw = userRow.rows[0].accounts;
        acctList = Array.isArray(raw) ? raw : JSON.parse(raw || '[]');
      } catch (e) { acctList = []; }
      if (Array.isArray(acctList)) {
        const rest = acctList.filter(function (a) { return a !== accountName; });
        await client.query('UPDATE users SET accounts=$2 WHERE username=$1', [username, JSON.stringify(rest)]);
      }
    }
    await client.query('COMMIT');
    return { ok: true };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
}

// 重命名账户：单事务内把所有允许改名的业务表（含 event.stock_swap_settlements）+ 账户元数据 + users.accounts 列表改为新名
// 锁序与 settleOne 保持一致：accounts -> account_data -> event.stock_swap_settlements -> users。
// 只改 account_name，不改动不可变 account_id，不重算交易或结算日期；失败整体回滚。
// ⚠️ 运行期只允许 DML：生产运行账号 portfolio_user 不是表 owner，任何 ALTER TABLE 都会报
//    "must be owner of table trades"（2026-10-26 线上实测）。
async function renameAccountData(username, oldName, newName) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // 1. 统一锁序：先锁原账户行，再锁目标名占位/版本行及相关结算行。
    const oldAccount = await client.query(
      'SELECT id, account_name FROM accounts WHERE username=$1 AND account_name=$2 FOR UPDATE',
      [username, oldName]
    );
    if (oldAccount.rowCount === 0) {
      await client.query('ROLLBACK');
      return { ok: false, status: 409, conflict: '原账户不存在' };
    }
    const accountId = oldAccount.rows[0].id;

    const dup = await client.query(
      'SELECT id FROM accounts WHERE username=$1 AND account_name=$2 FOR UPDATE',
      [username, newName]
    );
    if (dup.rowCount > 0) {
      await client.query('ROLLBACK');
      return { ok: false, status: 409, conflict: '该名称已被使用' };
    }

    // 锁 account_data 版本行（与换股结算/账本共用锁序）
    await client.query(
      'SELECT version FROM account_data WHERE username=$1 AND account_name=$2 FOR UPDATE',
      [username, oldName]
    );

    // 2. 锁并核对本账户的换股结算记录与目标唯一键冲突（Item 01 步骤 2-4）
    const beforeSwaps = (await client.query(
      `SELECT settlement_id, case_id, source_instrument_id, status, applied_trade_ids, account_id
         FROM event.stock_swap_settlements
        WHERE username = $1
          AND ((account_id IS NOT NULL AND account_id = $3) OR (account_id IS NULL AND account_name = $2))
        ORDER BY settlement_id
        FOR UPDATE`,
      [username, oldName, accountId]
    )).rows;

    if (beforeSwaps.length > 0) {
      const caseIds = beforeSwaps.map(r => r.case_id);
      const sourceIds = beforeSwaps.map(r => r.source_instrument_id);
      const swapCollisions = await client.query(
        `SELECT settlement_id, case_id, source_instrument_id
           FROM event.stock_swap_settlements
          WHERE username = $1
            AND account_name = $2
            AND (case_id, source_instrument_id) IN (
              SELECT * FROM UNNEST($3::bigint[], $4::bigint[])
            )
            AND NOT ((account_id IS NOT NULL AND account_id = $5) OR (account_id IS NULL AND account_name = $6))`,
        [username, newName, caseIds, sourceIds, accountId, oldName]
      );
      if (swapCollisions.rowCount > 0) {
        await client.query('ROLLBACK');
        return {
          ok: false,
          status: 409,
          conflict: '目标账户名已存在冲突的换股结算记录，已回滚',
        };
      }
    }

    // 3. 按操作语义发现允许改名的全部表（包含 event.stock_swap_settlements），
    //    严格按 (username + account_id) 定位，仅对 account_id IS NULL 的历史行兼容名称，
    //    绝不覆盖 account_id 非空且不一致的其他账户行。
    const tables = await listAccountScopedTables(client, { operation: 'rename' });
    for (const { table, hasAccountId } of tables) {
      const where = hasAccountId
        ? 'WHERE username=$1 AND ((account_id IS NOT NULL AND account_id=$4) OR (account_id IS NULL AND account_name=$2))'
        : 'WHERE username=$1 AND account_name=$2';
      const params = hasAccountId ? [username, oldName, newName, accountId] : [username, oldName, newName];
      await client.query(`UPDATE ${table} SET account_name=$3 ${where}`, params);
    }

    await client.query(
      'UPDATE accounts SET account_name=$3, updated_at=to_char(now(),\'YYYY-MM-DD HH24:MI:SS\') WHERE username=$1 AND id=$4 AND account_name=$2',
      [username, oldName, newName, accountId]
    );

    // 4. 运行期自检：核对本账户在所有审计表中的旧名残留
    const leftovers = await findAccountNameLeftovers(client, username, oldName, { accountId });
    if (leftovers.length) {
      await client.query('ROLLBACK');
      return {
        ok: false,
        status: 409,
        conflict: `改名未完成，已回滚：${leftovers.map(item => `${item.table}(${item.count})`).join('、')} 仍存在旧账户名数据`,
      };
    }

    // 5. 换股结算专项后置核验：结算 ID 集、状态、已应用交易引用在新账户名下必须完整可解析
    if (beforeSwaps.length > 0) {
      const afterSwaps = (await client.query(
        `SELECT settlement_id, status, applied_trade_ids
           FROM event.stock_swap_settlements
          WHERE username = $1 AND account_name = $2
            AND ((account_id IS NOT NULL AND account_id = $3) OR account_id IS NULL)
          ORDER BY settlement_id`,
        [username, newName, accountId]
      )).rows;
      const beforeIds = beforeSwaps.map(r => `${r.settlement_id}:${r.status}`).join(',');
      const afterIds = afterSwaps.map(r => `${r.settlement_id}:${r.status}`).join(',');
      if (beforeIds !== afterIds) {
        await client.query('ROLLBACK');
        return { ok: false, status: 409, conflict: '换股结算记录核验不一致，已回滚' };
      }
      const expectedTradeIds = [];
      for (const s of afterSwaps) {
        if (s.status === 'applied' && Array.isArray(s.applied_trade_ids)) {
          for (const tid of s.applied_trade_ids) {
            if (tid) expectedTradeIds.push(String(tid));
          }
        }
      }
      if (expectedTradeIds.length > 0) {
        const uniqueTradeIds = [...new Set(expectedTradeIds)];
        const { rows: matchedTrades } = await client.query(
          `SELECT id FROM trades WHERE username=$1 AND account_name=$2 AND id = ANY($3::text[])`,
          [username, newName, uniqueTradeIds]
        );
        if (matchedTrades.length !== uniqueTradeIds.length) {
          await client.query('ROLLBACK');
          return { ok: false, status: 409, conflict: '换股结算关联交易引用在新账户下缺失，已回滚' };
        }
      }
    }

    // 6. 同事务同步 users.accounts 列表（透传同一 client，不另取连接）
    const userRow = await client.query('SELECT accounts FROM users WHERE username=$1 FOR UPDATE', [username]);
    if (userRow.rows[0]) {
      let acctList = [];
      try {
        const raw = userRow.rows[0].accounts;
        acctList = Array.isArray(raw) ? raw : JSON.parse(raw || '[]');
      } catch (e) { acctList = []; }
      if (Array.isArray(acctList)) {
        const mapped = acctList.map(function (a) { return a === oldName ? newName : a; });
        await client.query('UPDATE users SET accounts=$2 WHERE username=$1', [username, JSON.stringify(mapped)]);
      }
    }
    await client.query('COMMIT');
    return { ok: true, accountId };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (e && e.code === '23505') return { ok: false, status: 409, conflict: '该名称已被使用或存在唯一键冲突' };
    throw e;
  } finally { client.release(); }
}


// 12.3 C：精简回执读取——只取版本号与指定日期净值行，不触发完整账户加载/归因/历史计算。
async function readNavSaveReceipt(username, accountName, date) {
  const [versionResult, rowResult] = await Promise.all([
    pool.query('SELECT version, pos_version, trade_version, nav_version, cashflow_version FROM account_data WHERE username=$1 AND account_name=$2', [username, accountName]),
    pool.query(`SELECT to_char(nav_date, 'YYYY-MM-DD') AS date, nav::float8 AS nav, total_asset::float8 AS "totalAsset",
            invested::float8 AS invested, hk_rate::float8 AS "hkRate", snapshot_at, snapshot_source AS "snapshotSource",
            source_priority AS "sourcePriority", is_locked AS "isLocked", calc_status AS "calcStatus", diagnostics
       FROM nav_history WHERE username=$1 AND account_name=$2 AND nav_date=$3::date LIMIT 1`,
      [username, accountName, date]),
  ]);
  const v = versionResult.rows[0] || {};
  return {
    versions: {
      version: Number(v.version) || 0, posVersion: v.pos_version || 0, tradeVersion: v.trade_version || 0,
      navVersion: v.nav_version || 0, cashflowVersion: v.cashflow_version || 0,
    },
    row: rowResult.rows[0] || null,
  };
}

async function withReadOnlyAccountSnapshot(username, accountName, runner) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const input = await loadAccountDataInSession(username, accountName, client, { includeDerived: false });
    const result = await runner(input, client.query.bind(client));
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  loadAccountData,
  loadAccountDataInSession,
  withReadOnlyAccountSnapshot,
  loadAccountSummary,
  saveAccountData,
  buildInstrumentIdMap,
  applyUnifiedValuation,
  resolveHkRateEvidence,
  saveDailyPrices,
  syncConfirmedCloseToPositions,
  loadDailyPrices,
  upsertNav,
  readNavSaveReceipt,
  getNavWriteDiagnostics,
  resetNavWriteDiagnosticsForTest,
  upsertIndexPoints,
  loadIndexPoints,
  migrateAccountsTable,
  getAccountMeta,
  deleteAccountData,
  renameAccountData,
  backupNavHistory,
  restoreNavHistory,
  clearNavHistory,
};

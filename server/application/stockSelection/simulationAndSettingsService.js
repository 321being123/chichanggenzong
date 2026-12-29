'use strict';

// 选股用户设置校验、个人模拟组合与回测门面（2026-12-28 Item 11 拆分自 stockSelectionService.js）
const RULES = require('../../domain/stockSelectionRules');
const RULES_V2 = require('../../domain/stockSelectionRulesV2');
const GRAHAM_RULES = require('../../domain/stockSelectionGrahamRules');
const PORTFOLIO = require('../../domain/stockSelectionPortfolio');
const repo = require('../../repositories/stockSelectionRepository');
const { withTransaction } = require('../../db/transaction');
const { normalizeMarket, normalizeStrategyCode, hashOf } = require('../../domain/stockSelectionFacts');

function createSimulationAndSettingsService(deps) {
  const {
    computeSelection,
    projectionRowsOfComputed,
    personalPortfolioOf,
    industryIdentityCountsOfProjectionRows,
    personalSelectionOutcomes,
    ensureRowDetail,
    isLightArchiveRun,
    isRealtimeRoutedRun,
    loadScreenDataset,
    portfolioOfEntry,
    grahamPortfolioOfEntry,
    hydrateProjectionRows,
    getBacktestService,
  } = deps;

const SETTINGS_SCHEMA_VERSION = 2;
const SETTINGS_LIMITS = Object.freeze({
  industriesPerMarket: 200,
  excludedInstruments: 500,
  noteLength: 100,
  codeLength: 20,
});

// 行业代码/备注是纯文本：长度受限、不做 HTML 转义后存储（前端渲染时转义），但不允许控制字符。
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function sanitizePlainText(value, maxLength) {
  const text = String(value === undefined || value === null ? '' : value);
  return text.replace(CONTROL_CHARS, '').slice(0, maxLength);
}

/**
 * 设置校验（方案 27.9）：资金字段沿用原合同，新字段以「省略=保留、显式空=清空」处理。
 * 旧客户端只提交资金字段时，服务端不能把已存的行业/证券排除一并清掉。
 */
function validateSettingsPayload(body, existing) {
  const errors = [];
  const pickRatio = (value, field) => {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > 1) errors.push(`${field} 必须是 0—1 之间的小数`);
    return Number.isFinite(n) ? n : null;
  };
  const prior = existing || {};
  const has = key => Object.prototype.hasOwnProperty.call(body || {}, key);
  const priorRatio = key => (prior[key] === undefined ? null : prior[key]);
  const settings = {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    // 资金字段：省略=保留，显式 null/空字符串=清空。行内排除入口不得把旧资金配置写成 null。
    budgetRatioA: pickRatio(has('budgetRatioA') ? body.budgetRatioA : priorRatio('budgetRatioA'), 'A股市场资金占比'),
    budgetRatioHk: pickRatio(has('budgetRatioHk') ? body.budgetRatioHk : priorRatio('budgetRatioHk'), '港股市场资金占比'),
    positionRatioA: pickRatio(has('positionRatioA') ? body.positionRatioA : priorRatio('positionRatioA'), 'A股目标股票仓位'),
    positionRatioHk: pickRatio(has('positionRatioHk') ? body.positionRatioHk : priorRatio('positionRatioHk'), '港股目标股票仓位'),
    totalCapital: has('totalCapital')
      ? (body.totalCapital === null || body.totalCapital === '' ? null : Number(body.totalCapital))
      : (prior.totalCapital === undefined ? null : prior.totalCapital),
  };
  if (settings.totalCapital !== null) settings.totalCapital = Number(settings.totalCapital);
  if (settings.totalCapital !== null && (!Number.isFinite(settings.totalCapital) || settings.totalCapital < 0)) {
    errors.push('总资金必须是非负数字');
  }
  const budgetSum = (settings.budgetRatioA || 0) + (settings.budgetRatioHk || 0);
  if (budgetSum > 1 + 1e-9) errors.push('两个市场资金占比之和不能超过 100%');

  // 行业排除：{ CN: [code...], HK: [code...] }，省略整个字段表示保留旧值。
  const rawIndustries = body.industryFilters === undefined ? prior.industryFilters : body.industryFilters;
  const industryFilters = { CN: [], HK: [] };
  if (rawIndustries !== undefined && rawIndustries !== null) {
    if (typeof rawIndustries !== 'object' || Array.isArray(rawIndustries)) {
      errors.push('行业排除格式不合法');
    } else {
      ['CN', 'HK'].forEach(market => {
        const list = rawIndustries[market];
        if (list === undefined) {
          // 只提交一个市场时，另一个市场保留旧值，不把"没提到"当"清空"。
          industryFilters[market] = Array.isArray(prior.industryFilters && prior.industryFilters[market])
            ? prior.industryFilters[market] : [];
          return;
        }
        if (!Array.isArray(list)) {
          errors.push(`${market} 市场行业排除必须是数组`);
          return;
        }
        const seen = new Set();
        list.forEach(item => {
          const code = typeof item === 'object' && item !== null ? item.code : item;
          const text = sanitizePlainText(code, 32).trim();
          if (!text) return;
          const industry = {
            code: text,
            system: typeof item === 'object' && item !== null ? sanitizePlainText(item.system, 32) || null : null,
            version: typeof item === 'object' && item !== null ? sanitizePlainText(item.version, 16) || null : null,
            name: typeof item === 'object' && item !== null ? sanitizePlainText(item.name, 64) || null : null,
          };
          const identity = PORTFOLIO.industryIdentityKey(industry);
          if (seen.has(identity)) return;
          seen.add(identity);
          industryFilters[market].push(industry);
        });
        if (industryFilters[market].length > SETTINGS_LIMITS.industriesPerMarket) {
          errors.push(`${market} 市场行业排除最多 ${SETTINGS_LIMITS.industriesPerMarket} 个`);
        }
      });
    }
  } else {
    industryFilters.CN = Array.isArray(prior.industryFilters && prior.industryFilters.CN) ? prior.industryFilters.CN : [];
    industryFilters.HK = Array.isArray(prior.industryFilters && prior.industryFilters.HK) ? prior.industryFilters.HK : [];
  }
  settings.industryFilters = industryFilters;

  // 证券排除：省略=保留；显式 [] 才是"全部恢复"。
  const rawExcluded = body.excludedInstruments === undefined ? prior.excludedInstruments : body.excludedInstruments;
  const excludedInstruments = [];
  if (rawExcluded !== undefined && rawExcluded !== null) {
    if (!Array.isArray(rawExcluded)) {
      errors.push('股票排除必须是数组');
    } else {
      const seen = new Set();
      rawExcluded.forEach(item => {
        if (typeof item !== 'object' || item === null) { errors.push('股票排除每项必须是对象'); return; }
        const market = String(item.market || '').toUpperCase();
        if (!['CN', 'HK'].includes(market)) { errors.push('股票排除的市场必须是 CN 或 HK'); return; }
        const code = sanitizePlainText(item.code, SETTINGS_LIMITS.codeLength).trim().toUpperCase();
        if (!code) { errors.push('股票排除的代码不能为空'); return; }
        const key = `${market}:${code}`;
        if (seen.has(key)) return;
        seen.add(key);
        excludedInstruments.push({
          market,
          code,
          instrumentId: item.instrumentId === undefined || item.instrumentId === null ? null : Number(item.instrumentId),
          note: sanitizePlainText(item.note, SETTINGS_LIMITS.noteLength) || null,
        });
      });
      if (excludedInstruments.length > SETTINGS_LIMITS.excludedInstruments) {
        errors.push(`股票排除最多 ${SETTINGS_LIMITS.excludedInstruments} 只`);
      }
    }
  } else if (Array.isArray(prior.excludedInstruments)) {
    prior.excludedInstruments.forEach(item => {
      if (!item || !item.market || !item.code) return;
      excludedInstruments.push({
        market: String(item.market).toUpperCase(),
        code: String(item.code).toUpperCase(),
        instrumentId: item.instrumentId === undefined ? null : item.instrumentId,
        note: item.note || null,
      });
    });
  }
  settings.excludedInstruments = excludedInstruments;
  // customFilterVersion 是结构版本，不能替代每次保存递增的 revision。
  settings.customFilterVersion = SETTINGS_SCHEMA_VERSION;

  if (errors.length) {
    const error = new Error(errors.join('；'));
    error.status = 400;
    throw error;
  }
  return settings;
}

async function getSettings(username) {
  const stored = await repo.readUserSettings(username);
  if (!stored) {
    const error = new Error('账号不存在');
    error.status = 404;
    throw error;
  }
  return { settings: stored.settings, revision: stored.revision };
}

/**
 * 保存设置：显式 revision 乐观锁 + 统一身份解析（方案 27.9）。
 * 用户填的代码必须唯一映射到一只证券，否则报错让用户写全代码，不猜、不静默丢弃。
 */
async function saveSettings({ username, body, expectedSubjectId }) {
  const stored = await repo.readUserSettings(username);
  if (!stored) {
    const error = new Error('账号不存在');
    error.status = 404;
    throw error;
  }
  const settings = validateSettingsPayload(body || {}, stored.settings || {});
  const expected = Number((body || {}).revision === undefined ? stored.revision : (body || {}).revision);
  if (!Number.isInteger(expected) || expected !== stored.revision) {
    const error = new Error('设置已被其他窗口修改，请刷新后重试');
    error.status = 409;
    error.code = 'STOCK_SELECTION_SETTINGS_REVISION_CONFLICT';
    throw error;
  }

  // 代码 → 统一身份：按市场分组批量解析，写回规范化代码与 instrument_id。
  const byMarket = { CN: [], HK: [] };
  settings.excludedInstruments.forEach(item => { byMarket[item.market].push(item.code); });
  const resolved = new Map();
  for (const market of ['CN', 'HK']) {
    if (!byMarket[market].length) continue;
    const rows = await repo.resolveInstrumentsByCodes({ market, codes: byMarket[market] });
    const byCode = new Map();
    rows.forEach(row => {
      const bare = String(row.code).split('.')[0].toUpperCase();
      [String(row.code).toUpperCase(), bare].forEach(key => {
        const list = byCode.get(key) || [];
        if (!list.some(item => Number(item.instrument_id) === Number(row.instrument_id))) list.push(row);
        byCode.set(key, list);
      });
    });
    for (const code of byMarket[market]) {
      const bare = code.split('.')[0];
      const candidates = byCode.get(code) || byCode.get(bare) || [];
      const unique = Array.from(new Map(candidates.map(row => [String(row.instrument_id), row])).values());
      if (!unique.length) {
        const error = new Error(`${market === 'CN' ? 'A股' : '港股'}代码 ${code} 未找到对应证券`);
        error.status = 400;
        throw error;
      }
      if (unique.length > 1) {
        const error = new Error(`${market === 'CN' ? 'A股' : '港股'}代码 ${code} 匹配到多只证券，请填写完整代码`);
        error.status = 400;
        throw error;
      }
      resolved.set(`${market}:${code}`, {
        instrumentId: Number(unique[0].instrument_id),
        code: String(unique[0].code),
        name: unique[0].name || null,
      });
    }
  }
  settings.excludedInstruments = settings.excludedInstruments.map(item => {
    const hit = resolved.get(`${item.market}:${item.code}`);
    return hit
      ? Object.assign({}, item, { instrumentId: hit.instrumentId, code: hit.code, name: hit.name })
      : item;
  });

  return repo.saveUserSettings({ username, settings, expectedRevision: expected, expectedSubjectId });
}

/** 个人排除的生效集合：只取本人设置里、当前市场范围内的行业代码与 instrument_id。 */
function exclusionOf(settings, market) {
  const source = settings || {};
  const industryFilters = (source.industryFilters && Array.isArray(source.industryFilters[market])
    ? source.industryFilters[market] : []).map(item => (typeof item === 'string' ? { code: item } : item)).filter(item => item && item.code);
  const industryCodes = industryFilters.map(item => item.code).filter(Boolean);
  const industryKeys = industryFilters.map(item => PORTFOLIO.industryIdentityKey(item)).filter(Boolean);
  const instrumentIds = (Array.isArray(source.excludedInstruments) ? source.excludedInstruments : [])
    .filter(item => item && String(item.market).toUpperCase() === market)
    .map(item => Number(item.instrumentId))
    .filter(id => Number.isFinite(id) && id > 0);
  return { industryFilters, industryCodes, industryKeys, instrumentIds };
}

function candidateInsertRowOfProjection(row) {
  const detail = row.detail || {};
  return {
    instrumentId: Number(row.instrument_id),
    companyId: row.company_id === null || row.company_id === undefined ? null : Number(row.company_id),
    code: row.code,
    name: row.name,
    industry: row.industry_code ? {
      code: row.industry_code, name: row.industry_name,
      system: row.industry_system, version: row.industry_version,
    } : null,
    currentPb: row.current_pb,
    historicalPbMax: row.historical_pb_max,
    historicalPbMin: row.historical_pb_min,
    currentPe: row.current_pe,
    profitStatus: row.profit_status || 'unknown',
    dividendYield: row.dividend_yield,
    equityAmount: row.equity_amount,
    equityCurrency: row.equity_currency,
    equityCny: row.equity_cny,
    fxRate: row.fx_rate,
    fxDate: row.fx_date,
    pbRank: row.pb_rank,
    peRank: row.pe_rank,
    dividendRank: row.dividend_rank,
    totalScore: row.total_score,
    selectionOrder: row.selection_order,
    filterStatus: row.filter_status,
    dataQualityStatus: row.data_quality_status || 'partial',
    exclusionReasons: row.exclusion_reasons || [],
    // detail 已由 compactCandidateDetail 生成；把顶层规则/异常一并带回，避免二次裁剪时被空对象覆盖。
    rules: detail.rules || {},
    anomaly: detail.anomaly || null,
    rankReady: row.rank_ready,
    rankBlockReasons: row.rank_block_reasons || [],
    riskStatus: detail.riskStatus || null,
    valuationStatus: row.valuation_status,
    valuationPassReason: row.valuation_pass_reason,
    ttmEvidenceRef: detail.ttmEvidenceRef || null,
    ttmStatusBasis: detail.ttmStatusBasis || null,
    detail,
    pbPositiveExtremaRatio: row.pb_positive_extrema_ratio,
    pbPeProduct: row.pb_pe_product,
    ttmProfitStatus: row.ttm_profit_status,
    pbCoverage: {
      coveredDays: row.pb_covered_days,
      expectedDays: row.pb_expected_days,
      gapDays: row.pb_gap_days,
      historyYears: row.pb_history_years,
    },
  };
}

/**
 * 个人测算的冻结投影：轻量归档源批次不再保存全市场候选，必须用同一套规则引擎重建，
 * 不能拿 ≤30 席成员冒充全市场；历史全量批次仍读自己的候选行（零迁移）。
 */
async function loadProjectionRowsForSource(source, tx) {
  if (isLightArchiveRun(source)) {
    const computed = await computeSelection({
      market: source.market,
      asOfDate: source.as_of_date_text,
      strategyCode: source.strategy_code || undefined,
      positionRatio: 1,
      writeUniverseArtifact: false,
      allowUniverseDrift: true,
    }, tx);
    return projectionRowsOfComputed(computed);
  }
  return repo.listCandidatesForProjection({ runId: source.run_id }, tx);
}

async function insertPersonalSelectedCandidates(tx, runId, rows, members) {
  const selectedIds = new Set((members || []).map(member => Number(member.instrumentId)));
  const selected = (rows || []).filter(row => selectedIds.has(Number(row.instrument_id)));
  if (!selected.length) return;
  // 个人测算只写入选 ≤30 席，按需明细只对这几十行生成，不触发全市场投影。
  selected.forEach(ensureRowDetail);
  await repo.insertCandidates(tx, runId, selected.map(candidateInsertRowOfProjection));
}

/**
 * 个人资金测算（方案 27.9）：个人结果是公共策略的覆盖层，不是公共组合本身。
 * - 源批次必须是**完整**质量通过的结果（daily 允许未发布但必须完整，方案 27.6）；
 * - 用完整冻结投影（游标分页，不受 5000 行限制），保留源名次与全部判定，不补 rankReady；
 * - 本人行业/证券排除 → 按原 selection_order 递补 → 席位与行业上限。
 */
async function createSimulation({ username, sourceRunId, positionRatio, budgetRatio, clientRequestId, expectedSettingsRevision, expectedSubjectId }, options = {}) {
  return withTransaction(async tx => {
    const summaryOf = run => {
      const summary = run && run.input_manifest && run.input_manifest.portfolio;
      return summary ? {
        excludedCount: Number(summary.excludedCount || 0),
        weightBasis: summary.weightBasis || null,
      } : null;
    };
    const reusedResult = async (runId, settingsRevision) => {
      const run = await repo.findRun(runId, tx);
      return { runId: Number(runId), reused: true, run, portfolio: summaryOf(run), settingsRevision };
    };
    const requestMarker = value => value === undefined ? '__omitted__' : value === null ? '__null__' : String(value);
    const requestValueMatches = (incoming, stored, effective, omittedValue, nullIsOmitted) => {
      // 响应丢失后的同请求恢复以已落库的有效值为准；省略/空值由服务端按原合同回退，不能把等价数字格式判成异参。
      if (incoming === undefined || incoming === '' || (incoming === null && nullIsOmitted)) {
        if (omittedValue === undefined) return stored === '__omitted__';
        return PORTFOLIO.clampRatio(omittedValue, null) === (effective == null ? null : Number(effective));
      }
      if (incoming === null) return effective === null || effective === undefined;
      const incomingNumber = Number(incoming);
      const effectiveNumber = effective === null || effective === undefined || effective === '' ? NaN : Number(effective);
      if (Number.isFinite(incomingNumber) && Number.isFinite(effectiveNumber)) return PORTFOLIO.clampRatio(incomingNumber, null) === effectiveNumber;
      return requestMarker(incoming) === requestMarker(stored) || requestMarker(incoming) === requestMarker(effective);
    };
    const requestMatchesRun = async run => {
      if (!run || Number(run.supersedes_run_id) !== Number(sourceRunId)) return false;
      const manifest = run.input_manifest || {};
      const requestInputs = manifest.requestInputs || {};
      const snapshot = manifest.settingsSnapshot;
      const savedBudget = snapshot ? (run.market === 'CN' ? snapshot.budgetRatioA : snapshot.budgetRatioHk) : undefined;
      // 旧版没有请求载荷快照：省略仓位固定为 1，省略预算固定为 null。
      const legacyDefaults = !manifest.requestInputs && !snapshot && !Object.prototype.hasOwnProperty.call(manifest, 'defaultPositionRatio');
      let defaultPosition = legacyDefaults ? 1 : Object.prototype.hasOwnProperty.call(manifest, 'defaultPositionRatio') ? manifest.defaultPositionRatio : undefined;
      if (defaultPosition === undefined && (positionRatio === undefined || positionRatio === null || positionRatio === '')) {
        // 旧批次没有冻结默认仓位时，只能从同一修订的公共来源和冻结设置恢复。
        const originalSource = await repo.findRun(sourceRunId, tx);
        if (originalSource && (!manifest.sourceRevision || Number(originalSource.revision || 1) === Number(manifest.sourceRevision))) {
          if (originalSource.position_ratio !== null && originalSource.position_ratio !== undefined) defaultPosition = originalSource.position_ratio;
          else if (snapshot) defaultPosition = (run.market === 'CN' ? snapshot.positionRatioA : snapshot.positionRatioHk) ?? null;
        }
      }
      if (!requestValueMatches(positionRatio, requestInputs.positionRatio, run.position_ratio, defaultPosition, true)
        || !requestValueMatches(budgetRatio, requestInputs.budgetRatio, run.budget_ratio, snapshot ? (savedBudget == null ? null : savedBudget) : legacyDefaults ? null : undefined, false)) return false;
      if (expectedSettingsRevision !== undefined && expectedSettingsRevision !== null
        && Number(expectedSettingsRevision) !== Number(run.settings_revision)) return false;
      return true;
    };
    const requestConflict = () => {
      const error = new Error('同一请求编号提交了不同参数，请刷新后重试');
      error.status = 409;
      error.code = 'STOCK_SELECTION_REQUEST_CONFLICT';
      return error;
    };
    const subjectId = await repo.readUserSubjectId(username, tx);
    if (expectedSubjectId && subjectId !== expectedSubjectId) {
      const error = new Error('登录账号已变化，请重新登录'); error.status = 401; error.code = 'AUTHENTICATION_REQUIRED'; throw error;
    }
    const recoverExistingRequest = async () => {
      if (!clientRequestId) return null;
      const binding = await repo.findStockSelectionRequestBinding({ username, subjectId, requestId: clientRequestId }, tx);
      if (binding) {
        if (!await requestMatchesRun(binding)) throw requestConflict();
        return reusedResult(binding.run_id, binding.settings_revision);
      }
      const legacy = await repo.findPersonalRunByRequestId({ username, subjectId, requestId: clientRequestId }, tx);
      if (!legacy) return null;
      if (!await requestMatchesRun(legacy)) throw requestConflict();
      await repo.bindStockSelectionRequest({ username, subjectId, requestId: clientRequestId, inputHash: legacy.input_hash, runId: legacy.run_id }, tx);
      return reusedResult(legacy.run_id, legacy.settings_revision);
    };
    const earlyResult = await recoverExistingRequest();
    if (earlyResult) return earlyResult;

    // 源批次与用户设置在同一事务内锁定；计算可在锁外优化，但写入前不能再信任旧 revision。
    const source = await repo.findRunForUpdate(sourceRunId, tx);
    if (!source) {
      const error = new Error('源批次不存在');
      error.status = 404;
      throw error;
    }
    const isPersonalSource = source.run_kind === 'personal';
    const sourceReady = source.quality_status === 'passed'
      && !!source.published_at && !source.is_shadow;
    if (!sourceReady || isPersonalSource) {
      const error = new Error('该批次尚未就绪或不可作为测算来源');
      error.status = 409;
      throw error;
    }
    const stored = await repo.readUserSettingsForUpdate(username, tx);
    if (!stored) {
      const error = new Error('账号不存在');
      error.status = 404;
      throw error;
    }
    if (expectedSubjectId && stored.subjectId !== expectedSubjectId) {
      const error = new Error('登录账号已变化，请重新登录'); error.status = 401; error.code = 'AUTHENTICATION_REQUIRED'; throw error;
    }
    // 首次查询后若有同请求正在提交，等待用户行锁后再查一次；恢复原请求优先于当前 revision。
    const lateResult = await recoverExistingRequest();
    if (lateResult) return lateResult;
    if (expectedSettingsRevision !== undefined && expectedSettingsRevision !== null
      && Number(expectedSettingsRevision) !== stored.revision) {
      const error = new Error('设置已被其他窗口修改，请刷新后重试');
      error.status = 409;
      error.code = 'STOCK_SELECTION_SETTINGS_REVISION_CONFLICT';
      throw error;
    }
    const settings = stored.settings || {};
    const exclusion = exclusionOf(settings, source.market);
    const strategyParams = Object.assign({}, RULES.DEFAULT_PARAMS, source.parameters || {});
    const savedPosition = source.market === 'CN' ? settings.positionRatioA : settings.positionRatioHk;
    const defaultPositionRatio = PORTFOLIO.clampRatio(source.position_ratio === null || source.position_ratio === undefined ? savedPosition : source.position_ratio, null);
    const ratioInput = positionRatio === undefined || positionRatio === null || positionRatio === ''
      ? (source.position_ratio === null || source.position_ratio === undefined ? savedPosition : source.position_ratio)
      : positionRatio;
    const ratio = PORTFOLIO.clampRatio(ratioInput, null);
    if (ratio === null) {
      const error = new Error('无法确定该来源批次的实际仓位，请先保存本市场仓位后重试');
      error.status = 409;
      error.code = 'STOCK_SELECTION_POSITION_REQUIRED';
      throw error;
    }
    const savedBudget = source.market === 'CN' ? settings.budgetRatioA : settings.budgetRatioHk;
    const budget = budgetRatio === undefined || budgetRatio === ''
      ? PORTFOLIO.clampRatio(savedBudget, null)
      : PORTFOLIO.clampRatio(budgetRatio, null);
    const settingsHash = hashOf({ settings, revision: stored.revision });
    // clientRequestId 是传输幂等标识，不进入内容哈希；同内容的多个请求仍可分别绑定。
    const payload = {
      source: Number(sourceRunId), sourceRevision: Number(source.revision || 1),
      positionRatio: ratio, budgetRatio: budget, owner: username,
      settingsRevision: stored.revision, settingsHash,
      excludedInstrumentIds: exclusion.instrumentIds.slice().sort((a, b) => a - b),
      excludedIndustryKeys: exclusion.industryKeys.slice().sort(),
      strategyCode: source.strategy_code || RULES.STRATEGY_CODE,
      formulaVersion: source.formula_version || strategyParams.formulaVersion,
    };
    const inputHash = hashOf(payload);
    const existing = await repo.findRunByIdempotencyKey(tx, {
      strategyId: Number(source.strategy_id), market: source.market, asOfDate: source.as_of_date_text,
      runKind: 'personal', inputHash, ownerUsername: username, ownerSubjectId: subjectId,
      periodType: source.period_type || null, isShadow: false,
    });
    if (existing) {
      if (clientRequestId) await repo.bindStockSelectionRequest({ username, subjectId, requestId: clientRequestId, inputHash, runId: existing }, tx);
      return reusedResult(existing, stored.revision);
    }

    const rows = await loadProjectionRowsForSource(source, tx);
    const portfolio = personalPortfolioOf(rows, { positionRatio: ratio, params: strategyParams, exclusion });
    // 个人批次也轻量落库：只写入选 ≤30 席对应的候选；源批次为轻量归档时读路径必须解析到本批次，
    // 否则个人排除递补出的股票不在源批次 ≤30 行里会 JOIN 断链。
    const lightSource = isLightArchiveRun(source);
    const runId = await repo.insertRun(tx, {
      strategyId: Number(source.strategy_id), market: source.market, runKind: 'personal',
      ownerUsername: username, ownerSubjectId: subjectId, quarter: source.quarter,
      asOfDate: source.as_of_date_text, knowledgeCutoff: source.knowledge_cutoff_text,
      executionStatus: 'succeeded', qualityStatus: source.quality_status,
      businessStatus: 'personal_simulation', inputHash,
      inputManifest: Object.assign({}, payload, {
        clientRequestId: clientRequestId || null,
        defaultPositionRatio,
        // 轻量源批次（≤30 席候选）无法提供全市场投影，个人读端必须解析到自己的 ≤30 行；
        // 历史全量源批次保持 source_run 兼容，仍读源批次全部候选。
        candidatesRefMode: lightSource ? 'self' : 'source_run',
        archiveMode: 'light',
        industryIdentityCounts: industryIdentityCountsOfProjectionRows(rows),
        requestInputs: { positionRatio: String(ratio), budgetRatio: budget === null ? '__null__' : String(budget) },
        settingsSnapshot: settings,
        portfolio: {
          selectedCount: portfolio.members.length, excludedCount: portfolio.excludedCount,
          weightBasis: portfolio.weightBasis,
          selectionOutcomes: personalSelectionOutcomes(portfolio),
        },
        quality: source.input_manifest ? source.input_manifest.quality : null,
      }),
      universeCount: Number(source.universe_count || 0), pendingCount: Number(source.pending_count || 0),
      selectedCount: portfolio.members.length,
      marketPb: source.market_pb === null ? null : Number(source.market_pb),
      marketPe: source.market_pe === null ? null : Number(source.market_pe),
      benchmarkCode: source.benchmark_code, valuationMethod: source.valuation_method,
      positionRatio: ratio, budgetRatio: budget, revision: 1, publishedAt: null,
      supersedesRunId: Number(sourceRunId), requestId: clientRequestId || null,
      periodType: source.period_type || null, periodKey: source.period_key || null,
      periodStart: source.period_start_text || null, periodEnd: source.period_end_text || null,
      settingsRevision: stored.revision, settingsHash, computedAt: new Date(), isShadow: false,
    });
    // 个人批次只写入选 ≤30 席成员与对应候选；不再调用 copyCandidates 整批复制全市场。
    await repo.insertMembers(tx, runId, portfolio.members);
    await insertPersonalSelectedCandidates(tx, runId, rows, portfolio.members);
    if (clientRequestId) {
      const binding = await repo.bindStockSelectionRequest({ username, subjectId, requestId: clientRequestId, inputHash, runId }, tx);
      if (binding && Number(binding.run_id) !== Number(runId)) {
        return reusedResult(binding.run_id, stored.revision);
      }
    }
    return { runId, reused: false, run: await repo.findRun(runId, tx), portfolio, settingsRevision: stored.revision };
  }, { tx: options.tx });
}

/** 回测入口（实现在 stockSelectionBacktest，这里只做权限与参数校验后的转发）。 */
async function runBacktest(input) {
  const backtest = getBacktestService();
  return backtest.runBacktest(input);
}

async function listRuns(query) {
  return repo.listRuns(query);
}

async function getBacktest(backtestId) {
  const row = await repo.findBacktest(backtestId);
  if (!row) return null;
  return backtestEnvelope(row);
}

async function getBacktestPeriods(query) {
  return repo.listBacktestPeriods(query);
}

function backtestEnvelope(row) {
  return {
    backtestId: Number(row.backtest_id),
    market: row.market,
    startDate: row.start_date ? String(row.start_date).slice(0, 10) : null,
    endDate: row.end_date ? String(row.end_date).slice(0, 10) : null,
    currency: row.currency,
    status: row.status,
    executionModelVersion: row.execution_model_version,
    costVersion: row.cost_version,
    benchmarkCode: row.benchmark_code,
    benchmarkReturnType: row.benchmark_return_type,
    metrics: row.metrics,
    diagnostics: row.diagnostics,
    createdAt: row.created_at,
  };
}

/** 回测历史列表：只读库，页面用来展示已有回测状态与"不可还原"原因。 */
async function listBacktests({ market, limit, offset }) {
  const result = await repo.listBacktests({ market, limit, offset });
  return { total: result.total, rows: result.rows.map(backtestEnvelope) };
}

  return {
    SETTINGS_SCHEMA_VERSION,
    SETTINGS_LIMITS,
    sanitizePlainText,
    validateSettingsPayload,
    getSettings,
    saveSettings,
    exclusionOf,
    candidateInsertRowOfProjection,
    loadProjectionRowsForSource,
    insertPersonalSelectedCandidates,
    createSimulation,
    runBacktest,
    listRuns,
    getBacktest,
    getBacktestPeriods,
    backtestEnvelope,
    listBacktests,
  };
}

module.exports = { createSimulationAndSettingsService };

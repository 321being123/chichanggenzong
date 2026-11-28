// 证券分析全景用例编排（2026-11-26）
// 职责：将同公司谱系（A/H/转债）、旗下转债状态、关联套利案件、选股体检、关联文章、本人持仓/自选汇总为统一上下文。
// 约束：0 SQL / 0 外网请求 / 0 DOM；所有事实只读仓储。
const hubRepo = require('../repositories/securityHubRepository');
const knowledgeRepo = require('../repositories/knowledgeRepository');
const { normalizeBondCode } = require('./convertibleBondAnalysis');
const { normalizeStockCode } = require('./stockAnalysis');
const { normalizeAnalyzableStockCode } = require('./securityAnalysisIdentity');
const { BUYER_OFFER_TITLE_PATTERN } = require('./arbitrageRules');

const STRATEGY_LABELS = {
  investment_essentials_adapted_v2: '投资要义 V2',
  graham_net_net_v1: '格雷厄姆低估',
};

const ARB_TYPE_LABELS = {
  a_cash_offer: '要约收购',
  a_share_swap: '换股合并',
  hk_privatisation: '港股私有化',
  hk_rights: '港股供股',
};

function normalizeAnySecurityCode(raw) {
  const s = String(raw || '').trim().toUpperCase();
  if (!s) return null;
  if (/^[0-9A-Z]{4,8}\.(SH|SZ|BJ|HK)$/.test(s)) return s;
  return normalizeBondCode(s) || normalizeStockCode(s) || normalizeAnalyzableStockCode(s) || null;
}

function finiteNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function computeRemainingYears(maturityDate) {
  if (!maturityDate) return null;
  const ts = Date.parse(String(maturityDate) + 'T00:00:00Z');
  if (!Number.isFinite(ts)) return null;
  const years = (ts - Date.now()) / (365.25 * 24 * 3600 * 1000);
  return Math.round(years * 100) / 100;
}

function computeArbitrageRefReturn(row) {
  const price = finiteNum(row.target_price);
  if (!price || price <= 0) return null;
  if (row.strategy_type === 'a_cash_offer' || row.strategy_type === 'hk_privatisation') {
    const offer = finiteNum(row.offer_price) || finiteNum(row.cash_choice_price);
    if (offer && offer > 0) return Math.round(((offer - price) / price) * 10000) / 100;
  }
  if (row.strategy_type === 'a_share_swap') {
    const ratio = finiteNum(row.swap_ratio);
    const refPrice = finiteNum(row.ref_price);
    const cash = finiteNum(row.cash_component) || 0;
    if (ratio && ratio > 0 && refPrice && refPrice > 0) {
      const targetVal = ratio * refPrice + cash;
      return Math.round(((targetVal - price) / price) * 10000) / 100;
    }
    const cashChoice = finiteNum(row.cash_choice_price) || finiteNum(row.offer_price);
    if (cashChoice && cashChoice > 0) return Math.round(((cashChoice - price) / price) * 10000) / 100;
  }
  return null;
}

function resolveArticleRelation(row, isBond) {
  if (row.hit_case) return '关联套利';
  if (row.hit_instrument) return isBond ? '本转债' : '本股';
  if (row.hit_company) return '同公司';
  return '关联研究';
}

function summarizeUserPositions(rawPositions, targetCode) {
  const targetBare = String(targetCode || '').split('.')[0].toUpperCase();
  let totalQuantity = 0;
  let totalCostAmount = 0;
  let currentQuantity = 0;
  let currentCostAmount = 0;
  const accounts = new Set();
  const items = [];
  (rawPositions || []).forEach(p => {
    const qty = finiteNum(p.quantity) || 0;
    const cost = finiteNum(p.cost) || 0;
    if (qty <= 0) return;
    accounts.add(p.account_name);
    totalQuantity += qty;
    totalCostAmount += qty * cost;
    const bare = String(p.code || '').split('.')[0].toUpperCase();
    const isCurrent = bare === targetBare;
    if (isCurrent) {
      currentQuantity += qty;
      currentCostAmount += qty * cost;
    }
    items.push({
      account_name: p.account_name,
      code: p.code,
      name: p.name || '',
      quantity: qty,
      cost: cost,
      is_current: isCurrent,
    });
  });
  return {
    accountsCount: accounts.size,
    totalQuantity: Math.round(totalQuantity * 100) / 100,
    avgCost: totalQuantity > 0 ? Math.round((totalCostAmount / totalQuantity) * 1000) / 1000 : null,
    currentQuantity: Math.round(currentQuantity * 100) / 100,
    currentAvgCost: currentQuantity > 0 ? Math.round((currentCostAmount / currentQuantity) * 1000) / 1000 : null,
    items,
  };
}

async function getSecurityHubContext(rawCode, userContext) {
  const canonicalCode = normalizeAnySecurityCode(rawCode);
  if (!canonicalCode) {
    const err = new Error('请输入有效的股票或可转债代码');
    err.status = 400;
    throw err;
  }
  const inst = await hubRepo.findInstrumentWithCompany({ canonicalCode });
  if (!inst) {
    return {
      found: false,
      security: { canonical_code: canonicalCode },
      companySecurities: [],
      ahPremiumPct: null,
      relatedBonds: [],
      relatedArbitrageCases: [],
      stockSelectionStatus: [],
      relatedArticles: [],
      userContext: null,
    };
  }

  const companySecurities = await hubRepo.listCompanySecurities({
    instrumentId: inst.instrument_id,
    companyId: inst.company_id,
    stockInstrumentId: inst.stock_instrument_id,
  });

  const allInstrumentIds = Array.from(new Set(
    [inst.instrument_id].concat(companySecurities.map(s => s.instrument_id)),
  ));
  const bondInstrumentIds = companySecurities
    .filter(s => s.asset_class === 'convertible_bond')
    .map(s => s.instrument_id);
  const stockInstrumentIds = companySecurities
    .filter(s => s.asset_class === 'stock')
    .map(s => s.instrument_id);

  // 计算 A/H 溢价率（仅当同公司同时有 CN 与 HK 股票且均有收盘价）
  const cnStock = companySecurities.find(s => s.asset_class === 'stock' && s.market === 'CN' && finiteNum(s.latest_close) > 0);
  const hkStock = companySecurities.find(s => s.asset_class === 'stock' && s.market === 'HK' && finiteNum(s.latest_close) > 0);

  const username = userContext && userContext.username ? userContext.username : null;
  const canonicalCodes = Array.from(new Set(
    [inst.canonical_code].concat(companySecurities.map(s => s.canonical_code)),
  ));
  const bareCodes = Array.from(new Set(canonicalCodes.map(c => String(c).split('.')[0])));

  const [fxRow, rawBonds, safetyRows, rawArb, rawSelection, userRaw, ksAccess] = await Promise.all([
    cnStock && hkStock ? hubRepo.readLatestFxRate({ baseCurrency: 'HKD', quoteCurrency: 'CNY' }) : Promise.resolve(null),
    bondInstrumentIds.length ? hubRepo.listRelatedBondDetails({ bondInstrumentIds }) : Promise.resolve([]),
    bondInstrumentIds.length ? hubRepo.readLatestPublishedSafetyRatings() : Promise.resolve([]),
    hubRepo.listRelatedArbitrageCases({
      instrumentIds: stockInstrumentIds.length ? stockInstrumentIds : allInstrumentIds,
      buyerOfferPattern: BUYER_OFFER_TITLE_PATTERN,
    }),
    inst.asset_class === 'stock'
      ? hubRepo.listStockSelectionStatus({ instrumentId: inst.instrument_id, market: inst.market })
      : Promise.resolve([]),
    username
      ? hubRepo.readUserSecurityContext({ username, canonicalCodes, bareCodes, targetCode: inst.canonical_code })
      : Promise.resolve(null),
    username ? knowledgeRepo.readUserAccess({ username }) : Promise.resolve(null),
  ]);

  let ahPremiumPct = null;
  let fxRate = null;
  if (cnStock && hkStock && fxRow && finiteNum(fxRow.rate) > 0) {
    fxRate = finiteNum(fxRow.rate);
    const hkInCny = finiteNum(hkStock.latest_close) * fxRate;
    if (hkInCny > 0) {
      ahPremiumPct = Math.round(((finiteNum(cnStock.latest_close) / hkInCny - 1) * 100) * 100) / 100;
    }
  }

  const safetyByCode = new Map();
  safetyRows.forEach(r => {
    const code = String(r.bond_code || '').trim().toUpperCase().split('.')[0];
    if (code) safetyByCode.set(code, r.safety || '');
  });

  const relatedBonds = rawBonds.map(b => ({
    instrument_id: b.instrument_id,
    bond_code: b.bond_code,
    security_code: b.security_code,
    bond_name: b.bond_name,
    status: b.status,
    is_current: b.instrument_id === inst.instrument_id,
    price: finiteNum(b.price),
    trade_date: b.trade_date || null,
    conversion_value: finiteNum(b.conversion_value),
    conversion_premium_pct: finiteNum(b.conversion_premium_pct),
    double_low: finiteNum(b.double_low),
    ytm_pre_tax: finiteNum(b.ytm_pre_tax),
    remain_size: finiteNum(b.remain_size),
    remaining_years: computeRemainingYears(b.maturity_date),
    maturity_date: b.maturity_date || null,
    rating: b.rating || '',
    safety: safetyByCode.get(String(b.security_code || '').toUpperCase()) || '',
    call_status: b.call_status || null,
    call_matched_days: b.call_matched_days != null ? Number(b.call_matched_days) : null,
    call_required_days: b.call_required_days != null ? Number(b.call_required_days) : null,
    no_call_until: b.no_call_until || null,
    revision_status: b.revision_status || null,
    revision_matched_days: b.revision_matched_days != null ? Number(b.revision_matched_days) : null,
    revision_required_days: b.revision_required_days != null ? Number(b.revision_required_days) : null,
    revision_next_eligible_date: b.revision_next_eligible_date || null,
    revision_motive_level: b.revision_motive_level || null,
  }));

  const idSet = new Set(allInstrumentIds);
  const relatedArbitrageCases = rawArb.map(c => {
    const isTarget = idSet.has(c.target_instrument_id);
    return {
      case_id: c.case_id,
      market: c.market,
      strategy_type: c.strategy_type,
      strategy_label: ARB_TYPE_LABELS[c.strategy_type] || c.strategy_type,
      role: isTarget ? 'target' : 'acquirer_reference',
      role_label: isTarget ? '被收购/被合并标的' : '换股吸收合并方',
      target_code: c.target_code,
      target_name: c.target_name,
      ref_code: c.ref_code || null,
      ref_name: c.ref_name || null,
      offer_price: finiteNum(c.offer_price),
      cash_choice_price: finiteNum(c.cash_choice_price),
      swap_ratio: finiteNum(c.swap_ratio),
      target_price: finiteNum(c.target_price),
      target_price_as_of: c.target_price_as_of || null,
      ref_expected_return_pct: computeArbitrageRefReturn(c),
      announced_at: c.announced_at || null,
      expected_completion_date: c.expected_completion_date || null,
    };
  });

  const stockSelectionStatus = rawSelection
    .filter(s => s.slot_no != null || s.filter_status != null)
    .map(s => ({
      strategy_code: s.strategy_code,
      strategy_label: STRATEGY_LABELS[s.strategy_code] || s.strategy_code,
      period_type: s.period_type,
      period_key: s.period_key,
      as_of_date: s.as_of_date,
      selected: s.slot_no != null,
      slot_no: s.slot_no != null ? Number(s.slot_no) : null,
      weight_in_market_budget: finiteNum(s.weight_in_market_budget),
      filter_status: s.filter_status || null,
      exclusion_reasons: Array.isArray(s.exclusion_reasons) ? s.exclusion_reasons : [],
    }));

  const relatedCaseIds = relatedArbitrageCases.map(c => c.case_id);
  const rawArticles = await knowledgeRepo.listPublishedArticlesForEntities({
    instrumentIds: [inst.instrument_id],
    companyIds: inst.company_id ? [inst.company_id] : [],
    arbitrageCaseIds: relatedCaseIds,
    limit: 30,
  });
  const isBond = inst.asset_class === 'convertible_bond';
  const relatedArticles = rawArticles.map(a => ({
    id: a.id,
    title: a.title,
    summary: a.summary || '',
    author_nickname: a.author_nickname || a.author_username || '',
    published_at: a.published_at,
    view_count: Number(a.view_count || 0),
    comment_count: Number(a.comment_count || 0),
    relation_label: resolveArticleRelation(a, isBond),
  }));

  let outUserContext = null;
  if (username && userRaw) {
    const canWriteArticle = !!(ksAccess && (
      ksAccess.role === 'admin'
      || ksAccess.knowledge_enabled
      || (ksAccess.permissions && ksAccess.permissions.knowledge_write === true)
    ));
    const posSummary = summarizeUserPositions(userRaw.positions, inst.canonical_code);
    outUserContext = {
      loggedIn: true,
      watchlisted: userRaw.watchlisted,
      canWriteArticle,
      latestTradeDate: userRaw.latestTradeDate,
      positions: posSummary,
    };
  }

  return {
    found: true,
    security: {
      instrument_id: inst.instrument_id,
      canonical_code: inst.canonical_code,
      name: inst.name,
      asset_class: inst.asset_class,
      market: inst.market,
      currency_code: inst.currency_code,
      status: inst.status,
      company_id: inst.company_id || null,
    },
    companySecurities: companySecurities.map(s => ({
      instrument_id: s.instrument_id,
      canonical_code: s.canonical_code,
      name: s.asset_class === 'convertible_bond' ? (s.bond_short_name || s.name) : s.name,
      asset_class: s.asset_class,
      market: s.market,
      currency_code: s.currency_code,
      status: s.status,
      is_current: s.instrument_id === inst.instrument_id,
      latest_close: finiteNum(s.latest_close),
      latest_trade_date: s.latest_trade_date || null,
    })),
    ahPremiumPct,
    fxRate,
    relatedBonds,
    relatedArbitrageCases,
    stockSelectionStatus,
    relatedArticles,
    userContext: outUserContext,
  };
}

module.exports = {
  normalizeAnySecurityCode,
  computeArbitrageRefReturn,
  getSecurityHubContext,
};

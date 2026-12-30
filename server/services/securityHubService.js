// 证券分析全景用例编排（2026-11-26）
// 职责：将同公司谱系（A/H/转债）、旗下转债状态、关联套利案件、选股体检、关联文章、本人持仓/自选汇总为统一上下文。
// 约束：0 SQL / 0 外网请求 / 0 DOM；所有事实只读仓储。
const hubRepo = require('../repositories/securityHubRepository');
const knowledgeRepo = require('../repositories/knowledgeRepository');
const { normalizeBondCode } = require('./convertibleBondAnalysis');
const { normalizeStockCode } = require('./stockAnalysis');
const { normalizeAnalyzableStockCode } = require('./securityAnalysisIdentity');
const { BUYER_OFFER_TITLE_PATTERN } = require('./arbitrageRules');
const accessControl = require('./accessControl');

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

// 本人持仓聚合：严禁跨证券或跨币种合并数量与成本。
// 仅同一证券（同一 instrument_id / 标准代码）允许跨账户汇总；首屏优先当前证券，其余同公司股/债单独成组。
function summarizeUserPositions(rawPositions, targetInstrumentId, targetCode) {
  const target = String(targetCode || '').toUpperCase();
  const groups = new Map();
  const accounts = new Set();
  (rawPositions || []).forEach(function (p) {
    const qty = finiteNum(p.quantity) || 0;
    if (qty <= 0) return;
    const cost = finiteNum(p.cost) || 0;
    const canonical = String(p.canonical_code || p.code || '').toUpperCase();
    const currency = String(p.currency_code || '').toUpperCase() || 'CNY';
    const key = (p.instrument_id ? 'id:' + p.instrument_id : 'code:' + canonical) + '|' + currency;
    if (!groups.has(key)) {
      groups.set(key, {
        instrument_id: p.instrument_id || null,
        canonical_code: canonical,
        name: p.display_name || p.name || '',
        market: p.market || '',
        currency_code: currency,
        asset_class: p.asset_class || '',
        quantity: 0,
        cost_amount: 0,
        accounts: [],
      });
    }
    const g = groups.get(key);
    g.quantity += qty;
    g.cost_amount += qty * cost;
    g.accounts.push({
      account_name: p.account_name,
      code: p.code,
      quantity: qty,
      cost: cost,
    });
    if (p.account_name) accounts.add(p.account_name);
  });
  const list = Array.from(groups.values()).map(function (g) {
    return {
      instrument_id: g.instrument_id,
      canonical_code: g.canonical_code,
      name: g.name,
      market: g.market,
      currency_code: g.currency_code,
      asset_class: g.asset_class,
      quantity: Math.round(g.quantity * 100) / 100,
      avg_cost: g.quantity > 0 ? Math.round((g.cost_amount / g.quantity) * 1000) / 1000 : null,
      accounts_count: g.accounts.length,
      accounts: g.accounts,
      is_current: (targetInstrumentId && g.instrument_id === targetInstrumentId)
        || (!targetInstrumentId && g.canonical_code === target),
    };
  });
  list.sort(function (a, b) {
    if (a.is_current !== b.is_current) return a.is_current ? -1 : 1;
    if (a.asset_class !== b.asset_class) return a.asset_class === 'stock' ? -1 : 1;
    return a.canonical_code.localeCompare(b.canonical_code);
  });
  const current = list.find(function (g) { return g.is_current; }) || null;
  return {
    accountsCount: accounts.size,
    groups: list,
    current: current,
    // 兼容旧展示字段：只代表「当前证券」跨账户汇总，绝不混入其他证券或币种
    totalQuantity: current ? current.quantity : 0,
    avgCost: current ? current.avg_cost : null,
    currentQuantity: current ? current.quantity : 0,
    currentAvgCost: current ? current.avg_cost : null,
  };
}

async function getSecurityHubContext(rawCode, userContext, options) {
  const opts = options || {};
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
      aPriceDate: null,
      hPriceDate: null,
      fxDate: null,
      fxSource: null,
      comparable: false,
      comparableReason: '未找到该证券',
      fxRate: null,
      relatedBonds: [],
      relatedArbitrageCases: [],
      arbitrageTotal: 0,
      stockSelectionStatus: [],
      relatedArticles: [],
      relatedArticlesTotal: 0,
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

  // A/H 溢价：必须同一交易日收盘 + 同日有效 HKD→CNY 汇率；错期或缺价一律不可比，不静默拼接不同日期价格
  const cnStock = companySecurities.find(s => s.asset_class === 'stock' && s.market === 'CN' && finiteNum(s.latest_close) > 0);
  const hkStock = companySecurities.find(s => s.asset_class === 'stock' && s.market === 'HK' && finiteNum(s.latest_close) > 0);
  const aPriceDate = cnStock ? (cnStock.latest_trade_date || null) : null;
  const hPriceDate = hkStock ? (hkStock.latest_trade_date || null) : null;

  const username = userContext && userContext.username ? userContext.username : null;
  const canonicalCodes = Array.from(new Set(
    [inst.canonical_code].concat(companySecurities.map(s => s.canonical_code)),
  ));
  // 服务层先按同公司唯一收窄裸码候选；仓储层再用 core.instruments 全局唯一校验，防止另一市场同裸码证券串标
  const bareCount = new Map();
  canonicalCodes.forEach(c => {
    const bare = String(c).split('.')[0].toUpperCase();
    bareCount.set(bare, (bareCount.get(bare) || 0) + 1);
  });
  const safeBareCodes = Array.from(bareCount.entries()).filter(([, n]) => n === 1).map(([bare]) => bare);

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
      ? hubRepo.readUserSecurityContext({
        username, instrumentIds: allInstrumentIds, canonicalCodes, bareCodes: safeBareCodes, targetCode: inst.canonical_code,
      })
      : Promise.resolve(null),
    // 证券/套利详情默认创建研究文章，写作入口按研究栏目权限计算（2026-11-29）
    username ? accessControl.loadSubjectAccess(username) : Promise.resolve(null),
  ]);

  let ahPremiumPct = null;
  let fxRate = null;
  let fxDate = null;
  let fxSource = null;
  let comparable = false;
  let comparableReason = '';
  if (!cnStock || !hkStock) {
    comparableReason = '缺少同公司 A/H 收盘价';
  } else if (!aPriceDate || !hPriceDate || aPriceDate !== hPriceDate) {
    comparableReason = 'A 股与 H 股收盘日不一致';
  } else if (!fxRow || !finiteNum(fxRow.rate)) {
    comparableReason = '缺少 HKD→CNY 汇率';
  } else {
    fxRate = finiteNum(fxRow.rate);
    fxDate = fxRow.rate_date || null;
    fxSource = fxRow.source || null;
    if (!fxDate || fxDate !== aPriceDate) {
      comparableReason = '汇率日期与收盘日不一致';
      fxRate = null;
    } else {
      const hkInCny = finiteNum(hkStock.latest_close) * fxRate;
      if (hkInCny > 0) {
        ahPremiumPct = Math.round(((finiteNum(cnStock.latest_close) / hkInCny - 1) * 100) * 100) / 100;
        comparable = true;
      } else {
        comparableReason = 'H 股折算价无效';
      }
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
    delisted: !!b.delisted,
    is_current: b.instrument_id === inst.instrument_id,
    price: finiteNum(b.price),
    trade_date: b.trade_date || null,
    conversion_value: finiteNum(b.conversion_value),
    conversion_premium_pct: finiteNum(b.conversion_premium_pct),
    double_low: finiteNum(b.double_low),
    ytm_pre_tax: finiteNum(b.ytm_pre_tax),
    remain_size: (() => {
      const n = finiteNum(b.remain_size);
      return n == null ? null : n / 100000000;
    })(),
    remaining_years: computeRemainingYears(b.maturity_date),
    maturity_date: b.maturity_date || null,
    rating: b.rating || '',
    safety: safetyByCode.get(String(b.security_code || '').toUpperCase()) || '',
    call_status: b.call_status || null,
    official_status: b.call_official_status || null,
    last_trade_date: b.call_last_trade_date || null,
    last_conversion_date: b.call_last_conversion_date || null,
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
      target_price_source: c.target_price_source || null,
      ref_expected_return_pct: computeArbitrageRefReturn(c),
      announced_at: c.announced_at || null,
      expected_completion_date: c.expected_completion_date || null,
    };
  });
  const arbitrageTotal = rawArb.length ? Number(rawArb[0].total_count || rawArb.length) : 0;

  // 选股状态：真实 week/day 双结果；未入选用 selected=false + 批次 as_of_date 表示（不依赖已裁剪的淘汰行）
  const stockSelectionStatus = rawSelection.map(s => ({
    strategy_code: s.strategy_code,
    strategy_label: STRATEGY_LABELS[s.strategy_code] || s.strategy_code,
    period_type: s.period_type,
    period_key: s.period_key,
    as_of_date: s.as_of_date || null,
    selected: s.selected === true,
    slot_no: s.selected === true && s.slot_no != null ? Number(s.slot_no) : null,
    weight_in_market_budget: finiteNum(s.weight_in_market_budget),
    weight_in_equity_target: finiteNum(s.weight_in_equity_target),
  }));

  const relatedCaseIds = relatedArbitrageCases.map(c => c.case_id);
  const articleLimit = Math.min(Math.max(Number(opts.articleLimit) || 20, 1), 100);
  const articleOffset = Math.max(Number(opts.articleOffset) || 0, 0);
  const rawArticles = await knowledgeRepo.listPublishedArticlesForEntities({
    instrumentIds: [inst.instrument_id],
    companyIds: inst.company_id ? [inst.company_id] : [],
    arbitrageCaseIds: relatedCaseIds,
    limit: articleLimit,
    offset: articleOffset,
  });
  const relatedArticlesTotal = rawArticles.length ? Number(rawArticles[0].total_count || rawArticles.length) : 0;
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
    const grants = (ksAccess && ksAccess.permissions) || [];
    const canWriteArticle = grants.indexOf('research.write_own') >= 0;
    const posSummary = summarizeUserPositions(userRaw.positions, inst.instrument_id, inst.canonical_code);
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
      delisted: !!s.delisted,
      is_current: s.instrument_id === inst.instrument_id,
      latest_close: finiteNum(s.latest_close),
      latest_trade_date: s.latest_trade_date || null,
    })),
    ahPremiumPct,
    aPriceDate,
    hPriceDate,
    fxDate,
    fxSource,
    comparable,
    comparableReason,
    fxRate,
    relatedBonds,
    relatedArbitrageCases,
    arbitrageTotal,
    stockSelectionStatus,
    relatedArticles,
    relatedArticlesTotal,
    relatedArticlesHasMore: relatedArticlesTotal > articleOffset + relatedArticles.length,
    userContext: outUserContext,
  };
}

module.exports = {
  normalizeAnySecurityCode,
  computeArbitrageRefReturn,
  getSecurityHubContext,
};

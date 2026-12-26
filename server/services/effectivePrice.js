// 持仓统一估值价格解析（合同 8.2/8.3/8.4）
// 唯一职责：在“账户 + 证券身份 + 市场 + 估值时点 + 价格政策版本”作用域内，
// 为一批证券批量选出唯一的 effectivePrice，并给出币种、价格类型、日期、来源、质量与缺失原因。
// 持仓、总资产、收益、归因和快照都必须消费同一批结果，禁止各自重新选价。
const crypto = require('crypto');
const repository = require('../repositories/effectivePriceRepository');
const { getMarketState } = require('./marketState');
const classifyCode = require('../../public/js/code-classify');
const { canonicalizeSecurityCode, normalizeNameText, normalizeInstrumentName, isInvalidNormalizedName, isCrossScriptNamePair, filterTrustedCorroboratedNames, namesCompatible: sharedNamesCompatible } = require('./securityIdentity');
const { isDelistedBond } = require('../domain/delistedBond');

const POLICY_VERSION = 'effective-price-v2';
// 最近多少个交易日参与选价/冲突核对（同一证券同一交易日的跨账户/跨用户记录都会读到）。
const RECENT_DATE_WINDOW = 6;
const CLOSE_DATE_LOOKBACK_DAYS = 15;
// 账户私有派生价来源：这类行不是市场事实，只回给其所属账户，不参与跨用户选价与冲突核对。
const PRIVATE_SOURCES = ['nav_import_anchor'];
const SHANGHAI_TIME_ZONE = 'Asia/Shanghai';

const QUALITY_RANK = {
  confirmed: 3,
  candidate: 2,
  legacy_unverified: 1,
  derived_reference: 1,
  stale_reference: 0,
  unverified_reference: -1,
};

const businessDateFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: SHANGHAI_TIME_ZONE });

function dateKey(value) {
  if (!value) return null;
  if (value instanceof Date) return businessDateFormatter.format(value);
  const text = String(value).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
}

function shanghaiClock(value) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: SHANGHAI_TIME_ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(value ? new Date(value) : new Date());
  const map = Object.fromEntries(parts.map(item => [item.type, item.value]));
  return `${map.hour}:${map.minute}`;
}

function shiftDate(date, days) {
  const base = new Date(`${date}T00:00:00Z`);
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

function codeVariants(code, isHk) {
  const list = [String(code || '').trim()].filter(Boolean);
  // 历史导入可能把港股五位代码补成六位，只对已确认港股做兼容。
  if (isHk && /^\d{5}$/.test(list[0])) list.push(list[0].padStart(6, '0'));
  if (isHk && /^\d{6}$/.test(list[0]) && list[0].startsWith('0')) list.push(list[0].slice(-5));
  return list;
}

// 市场归一：日价存 HK/CN，行情缓存存 hk/sh/sz/bj；同一段代码在不同市场是不同证券，
// 港股 00001 补零后与 A 股 000001 同形，只有市场一起匹配才不会串价。
// 统一价格键：市场 + 规范代码。同一账户可能同时持有 6 位 A 股与补零同形的港股，
// 只按代码做键会丢一只（或把两只的价格混成一只），因此结果与持仓映射都必须带上市场。
function priceKey(market, code) {
  return `${normalizeMarket(market) || 'UNKNOWN'}|${String(code || '').trim()}`;
}

// 来源标签本身带市场（收盘任务写 market_close_task:港股 / 历史补录按品种写），
// 这是可核实的凭据，比单纯按代码形状推断可靠。
function marketFromSource(source) {
  const text = String(source || '');
  if (!text) return null;
  if (/港股|\bHK\b|'HK'|market_close_task:港股/.test(text)) return 'HK';
  if (/A股|沪市|深市|京市|\bCN\b/.test(text)) return 'CN';
  return null;
}

// 日价行属于哪个市场：优先来源标签（可核实），其次 market 列（需有回填依据），
// 最后才是代码形状（5 位→HK；6 位不以 00 开头→CN）。
// 6 位以 00 开头存在“A 股 000001 vs 港股 00001 补零”的同形歧义：
// 没有可核实凭据时返回 UNKNOWN —— 身份不明就是缺口，绝不猜成 A 股。
function dailyRowMarketOf(row) {
  const fromSource = marketFromSource(row && row.source);
  const fromColumn = normalizeMarket(row && row.market);
  const code = String(row && row.code || '');
  if (fromSource && fromColumn && fromSource !== fromColumn) return 'UNKNOWN';
  if (fromSource) return fromSource;
  const basis = String((row && row.evidence && row.evidence.market_basis) || '');
  if (fromColumn) {
    const ambiguous = code.length === 6 && code.startsWith('00');
    if (ambiguous && !basis) return 'UNKNOWN';
    return fromColumn;
  }
  if (code.length === 5) return 'HK';
  if (code.length === 6 && !code.startsWith('00')) return 'CN';
  return 'UNKNOWN';
}

// 日价行的市场判定（价格索引唯一口径）：market 列明确就用它；
// 列里有其它值（脏值/UNKNOWN）保持 UNKNOWN 不猜；列空才按代码长度兜底。
function priceRowMarket(row) {
  const marketText = String((row && row.market) || '').toUpperCase();
  if (marketText === 'HK' || marketText === 'CN') return marketText;
  if (marketText) return 'UNKNOWN';
  const code = String((row && row.code) || '');
  if (code.length === 5) return 'HK';
  if (code.length === 6) return 'CN';
  return 'UNKNOWN';
}

// 持仓行优先读 market 列，兼容旧 subtype，无市场信息时按代码推断，避免把港股持仓当成 A 股。
function positionMarketOf(row) {
  return normalizeMarket(row && row.market)
    || normalizeMarket(row && row.subtype)
    || (String(row && row.code || '').replace(/\.HK$/i, '').length === 5 ? 'HK' : 'CN');
}

function normalizeMarket(value) {
  const text = String(value || '').trim().toLowerCase();
  if (!text) return null;
  if (text === 'hk' || text === '港股') return 'HK';
  if (['sh', 'sz', 'bj', 'cn', 'kcb', '沪市', '深市', '京市', '北交所', 'a股'].includes(text)) return 'CN';
  return null;
}

// ---------- 行情报价身份核对（P0 同码证券隔离） ----------
// 交易所级别标签（sh/sz/bj/hk）与 CN/HK 市场代码是两层语义：
// CN 市场下 000001.SZ（股票）与 000001.SH（指数）同码，必须用交易所 + 主档身份区分。
function exchangeOfLabel(value) {
  const text = String(value == null ? '' : value).trim().toLowerCase();
  if (!text) return null;
  if (['sh', 'sse', 'shse', '沪市', '上交所', '上海证券交易所', 'kcb', '科创板'].includes(text)) return 'sh';
  if (['sz', 'szse', '深市', '深交所', '深圳证券交易所'].includes(text)) return 'sz';
  if (['bj', 'bse', '京市', '北交所', '北京证券交易所'].includes(text)) return 'bj';
  if (['hk', 'hkex', 'sehk', '港股', '港交所', '香港交易所', '香港联合交易所'].includes(text)) return 'hk';
  return null;
}

function exchangeTokenOfCode(rawCode) {
  const text = String(rawCode == null ? '' : rawCode).trim().toUpperCase();
  const suffix = text.match(/\.(SH|SZ|BJ|HK)$/);
  if (suffix) return suffix[1].toLowerCase();
  const prefix = text.match(/^(SH|SZ|BJ|HK)(?=\d)/);
  if (prefix) return prefix[1].toLowerCase();
  return null;
}

function stripExchangeAffix(rawCode) {
  return String(rawCode == null ? '' : rawCode).trim()
    .replace(/\.(SH|SZ|BJ|HK|US)$/i, '')
    .replace(/^(SH|SZ|BJ|HK|US)(?=\d)/i, '');
}

function exchangeOfCodeShape(rawCode, rawName) {
  const info = classifyCode(stripExchangeAffix(rawCode), rawName) || {};
  const market = String(info.market || '').toLowerCase();
  if (market === 'sh' || market === 'kcb') return 'sh';
  if (['sz', 'bj', 'hk'].includes(market)) return market;
  return null;
}

function normalizedNameKey(value) {
  return normalizeNameText(value);
}

function assetClassHintOf(subject) {
  const declared = String(subject && subject.assetClass || '').trim().toLowerCase();
  if (declared) return declared;
  const subtype = String(subject && subject.subtype || '').trim();
  if (subtype === '股票') return 'stock';
  if (subtype === '可转债') return 'convertible_bond';
  if (subtype === 'ETF' || subtype === 'LOF' || subtype === '债券基金') return 'fund';
  if (subtype === '信用债') return 'bond';
  if (subtype === '指数') return 'index';
  return null;
}

function assetClassAllowed(assetClass, hint) {
  if (!hint) return true;
  const value = String(assetClass || '').trim().toLowerCase();
  if (hint === 'convertible_bond') return value === 'convertible_bond';
  if (hint === 'index') return value === 'index';
  if (hint === 'stock') return !['index', 'convertible_bond'].includes(value);
  if (hint === 'fund') return value !== 'index' && value !== 'convertible_bond';
  if (hint === 'bond') return value !== 'index';
  return true;
}

function subjectExchangeOf(subject) {
  const token = exchangeTokenOfCode(subject && subject.code);
  if (token) return token;
  const rawMarket = subject && subject.sourceMarket !== undefined ? subject.sourceMarket : subject && subject.market;
  const marketHint = exchangeOfLabel(rawMarket) || exchangeOfLabel(subject && subject.subtype);
  if (marketHint) return marketHint;
  return exchangeOfCodeShape(subject && subject.code, subject && subject.name);
}

function exchangeFromCanonicalSuffix(canonicalCode) {
  const match = String(canonicalCode || '').trim().toUpperCase().match(/\.(SH|SZ|BJ|HK)$/);
  return match ? match[1].toLowerCase() : null;
}

function exchangeFromIdentifierValue(value) {
  const text = String(value || '').trim().toUpperCase();
  const prefix = text.match(/^(SH|SZ|BJ|HK)(?=\d)/);
  if (prefix) return prefix[1].toLowerCase();
  const suffix = text.match(/\.(SH|SZ|BJ|HK)$/);
  if (suffix) return suffix[1].toLowerCase();
  return null;
}

// 主档交易所列可能被历史错误写入（2026-12-18 生产实测 49 只港股 .HK 被登记为 SZSE）。
// 身份交易所必须综合规范代码后缀、市场列、币种与供应商代码映射交叉核对，单一字段不裁决；
// 证据冲突且无法裁决时返回 null，让候选保持无法确认而不是猜成另一只证券。
function resolveInstrumentExchange(row, identifiers) {
  const scores = new Map();
  const add = (ex, weight) => { if (ex) scores.set(ex, (scores.get(ex) || 0) + weight); };
  add(exchangeFromCanonicalSuffix(row && row.canonical_code), 4);
  add(exchangeOfLabel(row && row.market), 2);
  add(String(row && row.currency_code || '').trim().toUpperCase() === 'HKD' ? 'hk' : null, 2);
  for (const item of identifiers || []) add(exchangeFromIdentifierValue(item.value), 2);
  add(exchangeOfLabel(row && row.exchange_code), 1);
  if (!scores.size) return null;
  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1]);
  if (ranked.length > 1 && ranked[0][1] === ranked[1][1]) return null;
  return ranked[0][0];
}

function buildInstrumentIndex(rows) {
  const byId = new Map();
  for (const row of rows || []) {
    if (!row || row.instrument_id == null) continue;
    const id = String(row.instrument_id);
    let inst = byId.get(id);
    if (!inst) {
      inst = {
        instrumentId: row.instrument_id,
        canonicalCode: String(row.canonical_code || '').trim().toUpperCase(),
        name: String(row.name || ''),
        assetClass: String(row.asset_class || '').trim().toLowerCase(),
        exchange: null,
        digits: String(row.canonical_code || '').replace(/\D/g, ''),
        identifiers: [],
        evidenceRow: {
          canonical_code: row.canonical_code,
          market: row.market,
          exchange_code: row.exchange_code,
          currency_code: row.currency_code,
        },
      };
      byId.set(id, inst);
    }
    if (row.identifier_value && row.source_code) {
      inst.identifiers.push({
        source: String(row.source_code || '').trim().toLowerCase(),
        type: String(row.identifier_type || '').trim(),
        value: String(row.identifier_value || '').trim(),
      });
    }
  }
  const instruments = [...byId.values()];
  for (const inst of instruments) {
    inst.exchange = resolveInstrumentExchange(inst.evidenceRow, inst.identifiers);
    delete inst.evidenceRow;
  }
  return instruments;
}

function namesCompatible(a, b) {
  return sharedNamesCompatible(a, b);
}

// F-11：复用 securityIdentity.isCrossScriptNamePair / filterTrustedCorroboratedNames 单一规则。

// F-12：判断非空输入是否混合了多个不同证券名称（如「天能动力岳阳兴长」/「天能動力/岳陽興長」）。
// 仅当同一份名称同时非精确命中 2 个以上不同规范名候选时才判混写歧义，绝不误伤携带脏 ID 的合法单名持仓。
function isMixedCandidateName(rawName, candidates) {
  const normSubj = normalizeInstrumentName(rawName);
  if (!normSubj || !Array.isArray(candidates) || candidates.length < 2) return false;
  const matching = candidates.filter(cand => namesCompatible(rawName, cand.name));
  const uniqueNames = new Set(matching.map(cand => normalizeInstrumentName(cand.name)).filter(Boolean));
  if (uniqueNames.size <= 1) return false;
  return !matching.some(cand => normalizeInstrumentName(cand.name) === normSubj);
}

function nameMatchesWithAlias(rawSubjectName, inst, options = {}) {
  if (namesCompatible(rawSubjectName, inst && inst.name)) return true;
  if (!isCrossScriptNamePair(rawSubjectName, inst && inst.name)) return false;
  const aliases = Array.isArray(options.corroboratedNames)
    ? options.corroboratedNames.map(v => String(v == null ? '' : v).trim()).filter(Boolean)
    : [];
  if (!aliases.length) return false;
  return aliases.some(alias => namesCompatible(rawSubjectName, alias));
}

function resolveSubjectIdentity(subject, instruments, options = {}) {
  const rawCode = String(subject && subject.code || '').trim();
  const digits = rawCode.replace(/\D/g, '');
  if (!digits) return null;
  const market = normalizeMarket(subject && subject.market);
  // F-08：五位港股与六位补零代码双向扩展候选（不仅限 market==='HK'），
  // 防止「000819 标为深市却填了天能动力」跳过跨市场候选而误取岳阳兴长报价。
  const variants = new Set([digits]);
  if (digits.length === 5) variants.add(digits.padStart(6, '0'));
  if (digits.length === 6 && digits.startsWith('0')) variants.add(digits.slice(-5));
  const rawSubjectName = subject && subject.name;
  const invalidSubjectName = isInvalidNormalizedName(rawSubjectName);
  const exchange = subjectExchangeOf(subject);
  const assetHint = assetClassHintOf(subject);
  const explicitToken = exchangeTokenOfCode(rawCode);
  const declaredInstrumentId = subject && subject.instrumentId != null && /^\d+$/.test(String(subject.instrumentId).trim())
    ? String(subject.instrumentId).trim() : null;

  const candidates = instruments.filter(inst => variants.has(inst.digits));
  // F-07/F-12：无效名称（ST/退/港股/N/C）与混合名称歧义检查必须置于所有成功返回路径（含 ID 优先分支）之前。
  if (invalidSubjectName) {
    return {
      unresolved: true, conflict: 'name_mismatch', instrumentId: null, canonicalCode: null,
      exchange, assetClass: assetHint, identifiers: [], digits,
    };
  }
  if (isMixedCandidateName(rawSubjectName, candidates)) {
    return {
      unresolved: true, conflict: 'identity_ambiguous', instrumentId: null, canonicalCode: null,
      exchange, assetClass: assetHint, identifiers: [], digits,
    };
  }

  // 1) F-01/F-11/F-12：优先使用统一证券 ID，但必须同时校验证券代码、显式交易所后缀、
  // 市场归属（CN/HK）、资产类别与证券名称/跨语种可信别名无冲突；任一冲突即拒绝采纳该脏 ID 并回到候选消歧。
  if (declaredInstrumentId) {
    const byId = instruments.filter(inst => String(inst.instrumentId) === declaredInstrumentId);
    if (byId.length === 1) {
      const inst = byId[0];
      const instDigits = String(inst.digits || '');
      const digitsMatch = instDigits === digits
        || (inst.exchange === 'hk' && (instDigits === digits.slice(-5) || instDigits.padStart(6, '0') === digits));
      const tokenOk = !explicitToken || explicitToken === inst.exchange;
      const assetOk = assetClassAllowed(inst.assetClass, assetHint);
      const nameOk = nameMatchesWithAlias(rawSubjectName, inst, options);
      const isHkInst = inst.exchange === 'hk';
      const marketFamilyOk = !market || (market === 'HK') === isHkInst;
      const shapeExchange = exchangeOfCodeShape(rawCode, subject && subject.name);
      const exchangeOk = !exchange || exchange === inst.exchange
        || (!explicitToken && !isHkInst && market !== 'HK' && shapeExchange === inst.exchange);
      if (digitsMatch && tokenOk && assetOk && nameOk && marketFamilyOk && exchangeOk) {
        return {
          instrumentId: inst.instrumentId, canonicalCode: inst.canonicalCode,
          name: inst.name || null,
          exchange: inst.exchange || exchange, assetClass: inst.assetClass || assetHint,
          identifiers: inst.identifiers, digits: inst.digits || digits, verified: true,
          ambiguousCode: candidates.length > 1,
          labelCorrected: Boolean(exchange && inst.exchange && exchange !== inst.exchange),
        };
      }
    }
  }

  if (!candidates.length) {
    if (!exchange) return { unresolved: true, exchange: null, assetClass: assetHint, identifiers: [], digits };
    return { instrumentId: null, canonicalCode: null, exchange, assetClass: assetHint, identifiers: [], digits, verified: false };
  }
  let matched = candidates;
  if (exchange) matched = matched.filter(inst => inst.exchange === exchange);
  if (assetHint) matched = matched.filter(inst => assetClassAllowed(inst.assetClass, assetHint));
  if (matched.length > 1) {
    const nameKey = normalizedNameKey(subject && subject.name);
    if (nameKey) {
      const byName = matched.filter(inst => normalizedNameKey(inst.name) === nameKey);
      if (byName.length) matched = byName;
    }
  }
  if (matched.length === 1) {
    const inst = matched[0];
    // F-12：再次核对混合名称歧义（无 ID 路径）。
    if (isMixedCandidateName(rawSubjectName, candidates)) {
      return {
        unresolved: true, conflict: 'identity_ambiguous', instrumentId: null, canonicalCode: null,
        exchange, assetClass: assetHint, identifiers: [], digits,
      };
    }
    // F-01/F-08/F-11：无论单候选还是多候选，只要调用方提供了非空名称，就必须与主档名称或同代码可信跨语种别名兼容；
    // 防止单侧主档缺失时冒名证券错误取价，同时放行 07489.HK「岚图汽车」vs 英文主档「VOYAH ...」的佐证场景。
    if (!nameMatchesWithAlias(rawSubjectName, inst, options)) {
      return {
        unresolved: true, conflict: 'name_mismatch', instrumentId: null, canonicalCode: null,
        exchange, assetClass: assetHint, identifiers: [], digits,
      };
    }
    return {
      instrumentId: inst.instrumentId, canonicalCode: inst.canonicalCode,
      name: inst.name || null,
      exchange: inst.exchange || exchange, assetClass: inst.assetClass || assetHint,
      identifiers: inst.identifiers, digits: inst.digits || digits, verified: true,
      ambiguousCode: candidates.length > 1,
    };
  }
  // #306：存量持仓历史市场/类型标签写错（如深市基金 161226/160719 被标为沪市/股票）时，
  // 仅在“无显式交易所后缀、主档全库仅唯一候选、均为沪深京场内品种、代码形态与主档一致、且名称无冲突”
  // 的严格条件下按主档纠正；同码股票/指数、港股/A股或名称冲突绝不猜测。
  if (matched.length === 0 && !explicitToken && market !== 'HK' && candidates.length === 1) {
    const inst = candidates[0];
    const shapeExchange = exchangeOfCodeShape(rawCode, subject && subject.name);
    const subjName = normalizedNameKey(subject && subject.name);
    const instName = normalizedNameKey(inst.name);
    const nameCompatible = !subjName || !instName || subjName === instName
      || subjName.includes(instName) || instName.includes(subjName);
    if (['sh', 'sz', 'bj'].includes(inst.exchange)
      && shapeExchange === inst.exchange
      && nameCompatible) {
      return {
        instrumentId: inst.instrumentId, canonicalCode: inst.canonicalCode,
        exchange: inst.exchange, assetClass: inst.assetClass || assetHint,
        identifiers: inst.identifiers, digits: inst.digits || digits, verified: true,
        labelCorrected: true,
      };
    }
  }
  // F-02/F-09：主档仅命中异市场候选、缺少本市场主档（如仅有 000819.SZ 而缺 00819.HK）时显式标 missing_market_master，
  // 禁止后续日价兜底冒充确认价，并让前端提示“暂无对应市场证券资料”而非误导用户改名。
  if (exchange && candidates.some(cand => (cand.exchange === 'hk') !== (exchange === 'hk'))) {
    return {
      unresolved: true, conflict: 'missing_market_master', instrumentId: null, canonicalCode: null,
      exchange, assetClass: assetHint, identifiers: [], digits,
    };
  }
  // 主档存在多个无法唯一确认的候选时显式标 identity_ambiguous。
  if (matched.length > 1) {
    return {
      unresolved: true, conflict: 'identity_ambiguous', instrumentId: null, canonicalCode: null,
      exchange, assetClass: assetHint, identifiers: [], digits,
    };
  }
  // 主档存在同码候选但无法唯一确认（或提示与主档冲突）：停止采用行情缓存，避免猜成指数或其他证券。
  return { unresolved: true, instrumentId: null, canonicalCode: null, exchange, assetClass: assetHint, identifiers: [], digits };
}

function identityExpectedSymbols(identity, source) {
  const result = new Set();
  const sourceKey = String(source || '').trim().toLowerCase();
  if (!sourceKey) return result;
  const identSource = sourceKey.startsWith('tushare') ? 'tushare' : sourceKey;
  for (const item of identity.identifiers || []) {
    if (String(item.source || '').trim().toLowerCase() === identSource) {
      result.add(String(item.value || '').trim().toUpperCase());
    }
  }
  if (result.size || !identity.exchange) return result;
  const digits = String(identity.digits || '');
  if (!digits) return result;
  const exchange = identity.exchange;
  if (identSource === 'tushare') {
    result.add(`${digits}.${exchange.toUpperCase()}`);
  } else if (['tencent', 'sina', 'xueqiu'].includes(identSource)) {
    const normalized = exchange === 'hk' ? digits.slice(-5).padStart(5, '0') : digits.padStart(6, '0');
    result.add(`${exchange}${normalized}`.toUpperCase());
  }
  return result;
}

function exchangeOfQuoteRow(row) {
  const label = exchangeOfLabel(row && row.market);
  if (label) return label;
  const symbolToken = exchangeTokenOfCode(row && row.symbol);
  if (symbolToken) return symbolToken;
  const market = String(row && row.market || '').trim().toUpperCase();
  if (market === 'HK') return 'hk';
  return exchangeOfCodeShape(row && row.code, row && row.name);
}

function cacheRowMatchesIdentity(row, identity, market, subjectName) {
  if (!identity || identity.unresolved) return false;
  const rowExchange = exchangeOfQuoteRow(row);
  if (identity.exchange && rowExchange && identity.exchange !== rowExchange) return false;
  if (identity.exchange && !rowExchange) return false;
  const symbol = String(row && row.symbol || '').trim();
  if (symbol) {
    const expected = identityExpectedSymbols(identity, row.source);
    if (expected.size && !expected.has(symbol.toUpperCase())) return false;
  }
  if (row && row.name && subjectName && !namesCompatible(subjectName, row.name)) return false;
  return normalizeMarket(row && row.market) === market;
}

function collectCorroboratedNamesForSubject(subject, cacheRows, dailyRows) {
  const market = normalizeMarket(subject && subject.market);
  const isHk = market === 'HK';
  const variants = codeVariants(subject.code, isHk);
  const exchange = subjectExchangeOf(subject);
  const rawNames = [];
  for (const row of cacheRows || []) {
    if (!row || !row.name || !variants.includes(String(row.code))) continue;
    if (normalizeMarket(row.market) !== market) continue;
    const rowEx = exchangeOfQuoteRow(row);
    if (exchange && rowEx && exchange !== rowEx) continue;
    rawNames.push(String(row.name).trim());
  }
  for (const row of dailyRows || []) {
    if (!row || !row.name || !variants.includes(String(row.code))) continue;
    if (dailyRowMarketOf(row) !== market) continue;
    if (PRIVATE_SOURCES.includes(String(row.source || ''))) continue;
    // F-08/F-11：仅已确认终盘日价名称可作跨语种可信别名佐证，禁止未确认/候选/过期旧价背书。
    if (row.quality !== 'confirmed' || row.is_final !== true) continue;
    rawNames.push(String(row.name).trim());
  }
  return filterTrustedCorroboratedNames(rawNames);
}

async function loadSubjectIdentities(subjects, asOf, query, clientLike, cacheRows = [], dailyRows = []) {
  const map = new Map();
  if (!subjects.length) return map;
  let instruments = [];
  if (query) {
    const digits = new Set();
    const canonicalCodes = new Set();
    const instrumentIds = new Set();
    for (const subject of subjects) {
      const code = String(subject && subject.code || '').trim();
      const rawDigits = code.replace(/\D/g, '');
      if (subject && subject.instrumentId != null && /^\d+$/.test(String(subject.instrumentId).trim())) {
        instrumentIds.add(String(subject.instrumentId).trim());
      }
      if (!rawDigits) continue;
      digits.add(rawDigits);
      // F-08：双向扩展 5 位港股与 6 位前导零代码，确保标为深市/沪市的补零代码也能查到对应港股主档。
      if (rawDigits.length === 5) digits.add(rawDigits.padStart(6, '0'));
      if (rawDigits.length === 6 && rawDigits.startsWith('0')) digits.add(rawDigits.slice(-5));
      if (/^\d{5,6}\.(SH|SZ|BJ|HK)$/.test(code.toUpperCase())) canonicalCodes.add(code.toUpperCase());
    }
    if (digits.size || canonicalCodes.size || instrumentIds.size) {
      const res = await repository.listInstrumentIdentityCandidates(
        [[...digits], [...canonicalCodes], asOf, [...instrumentIds]], clientLike);
      instruments = buildInstrumentIndex(res && res.rows);
    }
  }
  for (const subject of subjects) {
    const key = subject._key || priceKey(subject.market, subject.code);
    if (!key) continue;
    const corroboratedNames = collectCorroboratedNamesForSubject(subject, cacheRows, dailyRows);
    map.set(key, resolveSubjectIdentity(subject, instruments, { corroboratedNames }));
  }
  return map;
}

function marketOf(code, subtype, quoteCurrency, explicitMarket) {
  const fromExplicit = normalizeMarket(explicitMarket);
  if (fromExplicit) return fromExplicit;
  const currency = String(quoteCurrency || '').toUpperCase();
  if (currency === 'HKD') return 'HK';
  const fromSubtype = normalizeMarket(subtype);
  if (fromSubtype) return fromSubtype;
  const info = classifyCode(String(code || '')) || {};
  return info.isHK || info.market === 'hk' ? 'HK' : 'CN';
}

const MARKET_OPEN_CLOCK = '09:30';

function closeJobCodeFor(subject) {
  if (subject.market === 'HK') return 'market_close:港股';
  if (subject.market !== 'CN') return null;
  const code = String(subject.code).split('.')[0];
  if (/^(11|12)/.test(code)) return 'market_close:可转债';
  if (classifyCode.isFundEtfCode(code)) return 'market_close:LOF/ETF';
  if (code.length >= 6 && /^(00|30|60|68|92|[48])/.test(code) && !/债/.test(subject.name || '')) return 'market_close:A股';
  return null;
}

// 交易时段阶段：盘前、连续竞价中、盘中休息（午休/港股午后未开）、已收盘、非交易日、未知。
// 盘前当日还没有收盘价，最近“应有收盘日”是上一交易日；午休仍属当日，只是最新行情停在上午。
function sessionPhase(live, nowClock) {
  if (!live || live.status === 'unknown') return 'unknown';
  if (live.status === 'closed') return 'closed_day';
  if (live.isAfterMarketClose === true) return 'after_close';
  if (live.isTradingNow === true) return 'in_session';
  return nowClock && nowClock < MARKET_OPEN_CLOCK ? 'pre_open' : 'break';
}

// 最近一个“应有收盘价”的交易日：从 asOf 往前找该市场真实开市日。
// phase 决定起点：盘前与非交易日从上一日开始找，盘中/休息/收盘后从当日开始找。
// 市场日历缺失返回 null（未知），不用星期几猜开市。
async function expectedCloseDateFor(market, asOfDate, query, cache, phase) {
  const startOffset = phase === 'pre_open' || phase === 'closed_day' ? 1 : 0;
  for (let offset = startOffset; offset <= CLOSE_DATE_LOOKBACK_DAYS; offset++) {
    const date = shiftDate(asOfDate, -offset);
    const key = `${market}|${date}`;
    let state = cache.get(key);
    if (state === undefined) {
      state = await getMarketState({ market, businessDate: date, time: '23:59', query });
      cache.set(key, state);
    }
    if (!state || state.status === 'unknown') return null;
    if (state.status === 'open') return date;
  }
  return null;
}

// 当前时点的市场状态（含 isTradingNow / isAfterMarketClose），用于判定取价类型。
// 历史时点不使用该状态：历史价格只取当时已落库的收盘事实。
async function liveMarketStateFor(market, asOfDate, nowAt, query, cache) {
  const key = `${market}|${asOfDate}|live`;
  if (cache.has(key)) return cache.get(key);
  const state = await getMarketState({ market, businessDate: asOfDate, time: shanghaiClock(nowAt), query });
  cache.set(key, state);
  return state;
}

function pickBestByQuality(rows) {
  if (!rows || !rows.length) return null;
  return rows.slice().sort((a, b) => {
    const rankDiff = (QUALITY_RANK[b.quality] ?? 0) - (QUALITY_RANK[a.quality] ?? 0);
    if (rankDiff !== 0) return rankDiff;
    return Number(b.revision || 0) - Number(a.revision || 0);
  })[0];
}

// 跨日期回退最近收盘价时必须先限定最高质量等级（confirmed 优先于 candidate），再按交易日降序与 revision 择优。
function pickLatestBestByQuality(rows) {
  if (!rows || !rows.length) return null;
  return rows.slice().sort((a, b) => {
    const rankDiff = (QUALITY_RANK[b.quality] ?? 0) - (QUALITY_RANK[a.quality] ?? 0);
    if (rankDiff !== 0) return rankDiff;
    const dateDiff = String(dateKey(b.date) || '').localeCompare(String(dateKey(a.date) || ''));
    if (dateDiff !== 0) return dateDiff;
    return Number(b.revision || 0) - Number(a.revision || 0);
  })[0];
}

/**
 * 解析一批证券在某个估值时点的唯一生效价格。
 *
 * @param {object} options
 * @param {string} options.username            账户归属主体（来自鉴权上下文，不接受客户端传入）
 * @param {string} options.accountName         账户名
 * @param {Array}  options.subjects            [{ code, market?, subtype?, quoteCurrency? }]
 * @param {string} options.asOf                估值业务日 YYYY-MM-DD
 * @param {'current'|'historical'} options.mode
 * @param {string} [options.at]                当前模式的估值截止时刻（默认取服务器当前时刻）
 * @param {Function} [options.query]           SQL 执行器（必须来自当前事务/连接）
 */
async function resolveEffectivePrices(options = {}) {
  const query = options.query;
  const username = options.username;
  const accountName = options.accountName;
  const mode = options.mode === 'historical' ? 'historical' : 'current';
  const asOf = dateKey(options.asOf) || dateKey(new Date());
  const subjects = dedupeSubjects(options.subjects);
  const nowAt = options.at ? new Date(options.at) : new Date();

  const empty = { asOf, mode, revision: null, prices: new Map(), missing: [], conflicts: [],
    status: { complete: true, partial: false, confirmed: 0, candidate: 0, manualDelisted: 0, unverified: 0,
      stale: 0, legacy: 0, untrusted: 0, conflictCount: 0, missingCount: 0,
      expectedCloseDates: {}, reasonCodes: [] } };
  // 纯现金账户（没有任何需要报价的正数量证券）并不缺价，不能因此判成估值不完整。
  // 空集合的完整性由“没有需要定价的持仓”本身证明，而不是靠有没有价格记录。
  if (!subjects.length) return empty;

  const stateCache = new Map();
  const expectedByMarket = new Map();
  const phaseByMarket = new Map();
  const previousCloseByMarket = new Map();
  const isToday = asOf === dateKey(new Date());
  const nowClock = shanghaiClock(nowAt);
  for (const subject of subjects) {
    const market = normalizeMarket(subject.market) || marketOf(subject.code, subject.subtype, subject.quoteCurrency);
    subject.market = market;
    if (!expectedByMarket.has(market)) {
      const live = mode === 'current' && isToday
        ? await liveMarketStateFor(market, asOf, nowAt, query, stateCache)
        : null;
      const phase = live ? sessionPhase(live, nowClock) : 'historical';
      phaseByMarket.set(market, phase);
      expectedByMarket.set(market, await expectedCloseDateFor(market, asOf, query, stateCache, phase));
      if (phase === 'after_close' || phase === 'in_session' || phase === 'break') {
        previousCloseByMarket.set(market, await expectedCloseDateFor(market, asOf, query, stateCache, 'pre_open'));
      }
    }
  }

  // 仓储层接受外层事务连接；调用方传入的是 SQL 执行器，这里包一层保持同一事务快照。
  const clientLike = query ? { query } : undefined;
  const lookupCodes = new Set();
  for (const subject of subjects) {
    codeVariants(subject.code, subject.market === 'HK').forEach(code => lookupCodes.add(code));
  }
  const lookupList = [...lookupCodes];

  const closeJobCodes = [...new Set(subjects
    .filter(subject => phaseByMarket.get(subject.market) === 'after_close' && previousCloseByMarket.get(subject.market))
    .map(closeJobCodeFor).filter(Boolean))];
  // 同一事务连接上顺序执行（避免 node-postgres 在同一连接并发 query 的弃用行为与事务快照风险）。
  const dailyRes = query
    ? await repository.listRecentDailyPriceCandidates(
        [username, lookupList, asOf, PRIVATE_SOURCES, RECENT_DATE_WINDOW], clientLike)
    : { rows: [] };
  const cacheRes = mode === 'current'
    ? await repository.listQuoteCacheCandidates([lookupList, options.quoteSources || null], clientLike)
    : { rows: [] };
  const positionRes = mode === 'current' && accountName
    ? await repository.listPositionPriceCache([username, accountName, lookupList], clientLike)
    : { rows: [] };
  const closeJobRes = closeJobCodes.length
    ? await repository.listCloseJobStatuses([asOf, closeJobCodes], clientLike)
    : { rows: [] };
  const closeJobStatuses = new Map(closeJobRes.rows.map(row => [row.job_code, row.status]));

  const dailyRows = dailyRes.rows || [];
  const cacheRows = cacheRes.rows || [];
  const positionRows = positionRes.rows || [];

  // F-11：将同代码同市场的缓存/日价名称作为跨语种可信别名佐证传入身份解析（如 07489.HK 岚图汽车 vs 英文主档 VOYAH ...）。
  const identityByKey = await loadSubjectIdentities(subjects, asOf, query, clientLike, cacheRows, dailyRows);

  const prices = new Map();
  const missing = [];
  const conflicts = [];
  const reasonCodes = new Set();

  for (const subject of subjects) {
    const code = subject.code;
    // 市场必须取自主体本身（同形代码可能一只 CN 一只 HK），不能再按代码回查。
    const market = subject.market;
    const isHk = market === 'HK';
    const expectedCloseDate = expectedByMarket.get(market) || null;
    const variants = codeVariants(code, isHk);
    // 市场 + 代码变体共同匹配：只按代码会把 A 股 000001 当成港股 00001 的候选。
    const rowsForCode = dailyRows.filter(row =>
      variants.includes(String(row.code)) && dailyRowMarketOf(row) === market);
    // 普通证券的收盘价是公开市场事实：跨账户、跨用户都读同一批行，不再按用户各选一份。
    const sharedRows = rowsForCode.filter(row => !PRIVATE_SOURCES.includes(String(row.source || '')));
    // 账户私有派生价（导入锚点固化价等）只允许本账户兜底使用，不冒充市场收盘价。
    const ownPrivateRows = rowsForCode.filter(row => PRIVATE_SOURCES.includes(String(row.source || ''))
      && String(row.username || '') === String(username || '')
      && String(row.account_name || '') === String(accountName || ''));
    const closeJobCode = closeJobCodeFor(subject);
    const subjectMapKey = subject._key || priceKey(market, code);
    const resolved = resolveOne({
      code, subjectName: subject.name || '', market, isHk, expectedCloseDate, mode, asOf, nowAt, isToday,
      sharedRows, ownPrivateRows, cacheRows, positionRows, stateCache, variants,
      identity: identityByKey.get(subjectMapKey) || null,
      phase: phaseByMarket.get(market) || 'historical',
      previousCloseDate: closeJobCode ? previousCloseByMarket.get(market) : null,
      closeJobStatus: closeJobStatuses.get(closeJobCode),
    });
    if (resolved.conflict) conflicts.push(resolved.conflict);
    if (resolved.price) {
      prices.set(subjectMapKey, resolved.price);
    } else {
      missing.push({ ...resolved.missing, key: subjectMapKey });
      reasonCodes.add(resolved.missing.reason);
    }
  }

  // 完整性按“价格资格”判定，而不是按“有没有拿到一个数字”判定：
  // 只有已确认收盘价，或当日正在交易时段的实时候选，才算可信；
  // 遗留未核验价、收盘后仍未确认终盘的候选、过期价、兼容持仓价都不构成完整估值。
  // 账户级 reasonCodes 只汇总导致不完整或存在冲突的原因；已通过可信校验的退市固定价
  // （price_manual_delisted）保留在单只价格行与 manualDelisted 计数中，不再污染账户级不完整原因（#225）。
  const counts = countQuality(prices);
  const untrusted = [];
  for (const [key, row] of prices.entries()) {
    const trusted = isTrustworthyPrice(row, stateCache, mode, isToday, asOf);
    if (!trusted) {
      untrusted.push(key);
      (row.reasonCodes || []).forEach(reason => reasonCodes.add(reason));
    } else if ((row.reasonCodes || []).includes('cross_account_price_conflict')) {
      reasonCodes.add('cross_account_price_conflict');
    }
  }
  const missingCount = missing.length;
  const conflictCount = conflicts.length;
  const complete = missingCount === 0 && untrusted.length === 0 && conflictCount === 0;
  const partial = !complete;
  if (untrusted.length) reasonCodes.add('price_not_confirmed');
  if (conflictCount) reasonCodes.add('cross_account_price_conflict');
  const revision = buildRevision({ username, accountName, mode, asOf, prices, policy: POLICY_VERSION });

  return {
    asOf,
    mode,
    revision,
    policyVersion: POLICY_VERSION,
    prices,
    missing,
    conflicts,
    status: {
      complete,
      partial,
      confirmed: counts.confirmed,
      candidate: counts.candidate,
      manualDelisted: counts.manualDelisted,
      unverified: counts.unverified,
      stale: counts.stale,
      legacy: counts.legacy,
      untrusted: untrusted.length,
      untrustedCodes: untrusted,
      conflictCount,
      missingCount,
      expectedCloseDates: Object.fromEntries([...expectedByMarket.entries()].map(([market, date]) => [market, date])),
      reasonCodes: [...reasonCodes],
    },
  };
}

// 价格资格：已确认收盘一律可信；当日交易时段内的实时候选属于“当前价”，可参与当前估值；
// 其余（收盘后仍未确认终盘的候选、遗留未核验、过期、兼容持仓价）都不可信。
function isTrustworthyPrice(row, stateCache, mode, isToday, asOf) {
  if (row.quality === 'confirmed') return row.isFinal !== false;
  // 退市债固定价只在当前估值生效：它来自本账户保留的最后退市价，不是市场收盘价，
  // 但对该账户的当前资产是有效依据；历史重建仍只认当时落库的已确认收盘事实。
  if (row.quality === 'manual_delisted') return mode === 'current';
  if (row.quality !== 'candidate') return false;
  if (mode !== 'current' || !isToday) return false;
  const live = stateCache.get(`${row.market}|${asOf}|live`);
  if (!live || live.status !== 'open') return false;
  // 盘中与盘中休息都允许用当日最新行情作为“当前价”，盘中休息时它就是上午最后成交。
  return live.isTradingNow === true || (row.priceKind === 'intraday_last' && live.isAfterMarketClose !== true);
}

function subjectIdentitySuffix(subject) {
  if (subject && subject.subjectKey) return `sk:${String(subject.subjectKey)}`;
  const id = subject && subject.instrumentId != null && /^\d+$/.test(String(subject.instrumentId).trim())
    ? String(subject.instrumentId).trim() : '';
  const ex = exchangeOfLabel(subject && (subject.sourceMarket !== undefined ? subject.sourceMarket : subject.market)) || '';
  const sub = String(subject && subject.subtype || '').trim();
  const nm = normalizedNameKey(subject && subject.name);
  // F-02：即使两条持仓携带相同 instrumentId，只要名称/市场/细类不同也必须分别参与身份校验，严禁提前合并造成结果依赖顺序。
  return `id:${id}|ex:${ex}|sub:${sub}|nm:${nm}`;
}

function dedupeSubjects(subjects) {
  const normalized = (subjects || []).map(subject => {
    const code = String(subject && subject.code || '').trim();
    if (!code) return null;
    const sourceMarket = subject.market;
    const market = normalizeMarket(subject.market) || marketOf(code, subject.subtype, subject.quoteCurrency);
    return { ...subject, code, market, sourceMarket, _baseKey: priceKey(market, code) };
  }).filter(Boolean);

  // 统计同一 CN|code 下是否出现多个不同身份的持仓（例如同账户同时持有 000001 平安银行与 000001 上证指数）。
  const baseVariants = new Map();
  for (const s of normalized) {
    if (!baseVariants.has(s._baseKey)) baseVariants.set(s._baseKey, new Set());
    baseVariants.get(s._baseKey).add(subjectIdentitySuffix(s));
  }

  const seen = new Map();
  for (const s of normalized) {
    const hasCollision = baseVariants.get(s._baseKey).size > 1;
    const key = hasCollision ? `${s._baseKey}#${subjectIdentitySuffix(s)}` : s._baseKey;
    if (!seen.has(key)) seen.set(key, { ...s, _key: key });
  }
  return [...seen.values()];
}

// 供账户估值层与 resolveEffectivePrices 共用同一套键判定，避免同码多身份互相覆盖。
function subjectLookupKey(subject, allSubjects) {
  const code = String(subject && subject.code || '').trim();
  const market = normalizeMarket(subject && subject.market) || marketOf(code, subject && subject.subtype, subject && subject.quoteCurrency);
  const baseKey = priceKey(market, code);
  if (!Array.isArray(allSubjects) || allSubjects.length < 2) return baseKey;
  const variants = new Set();
  for (const item of allSubjects) {
    const ic = String(item && item.code || '').trim();
    if (!ic) continue;
    const im = normalizeMarket(item && item.market) || marketOf(ic, item && item.subtype, item && item.quoteCurrency);
    if (priceKey(im, ic) === baseKey) variants.add(subjectIdentitySuffix(item));
  }
  return variants.size > 1 ? `${baseKey}#${subjectIdentitySuffix(subject)}` : baseKey;
}

function countQuality(prices) {
  const counts = { confirmed: 0, candidate: 0, manualDelisted: 0, unverified: 0, stale: 0, legacy: 0 };
  for (const row of prices.values()) {
    if (row.quality === 'confirmed') counts.confirmed += 1;
    else if (row.quality === 'manual_delisted') counts.manualDelisted += 1;
    else if (row.quality === 'legacy_unverified' || row.quality === 'derived_reference') counts.legacy += 1;
    else if (row.quality === 'stale_reference' || row.priceKind === 'stale_close') counts.stale += 1;
    else if (row.quality === 'unverified_reference') counts.unverified += 1;
    else counts.candidate += 1;
  }
  return counts;
}

function buildRevision({ username, accountName, mode, asOf, prices, policy }) {
  const parts = [policy, mode, asOf, username || '', accountName || ''];
  // 键本身就是「市场|代码」，直接参与摘要，避免同形代码互相覆盖版本。
  for (const key of [...prices.keys()].sort()) {
    const row = prices.get(key);
    parts.push([key, row.price, row.tradeDate, row.quality, row.revision, row.sourceRef].join(':'));
  }
  return crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 16);
}

// 单只证券的取价判定：按合同 8.3 的时段表给出价格类型，缺证据时明确缺失原因。
function resolveOne(context) {
  const { code, subjectName, market, isHk, expectedCloseDate, mode, asOf, nowAt, isToday,
    sharedRows, ownPrivateRows, cacheRows, positionRows, stateCache, variants, identity,
    phase, previousCloseDate, closeJobStatus } = context;
  const currency = isHk ? 'HKD' : 'CNY';
  const empty = reason => ({ missing: { code, market, currency, expectedCloseDate, reason }, conflict: null });

  const isIndexIdentity = Boolean(identity && identity.verified && identity.assetClass === 'index');
  const shared = sharedRows
    .filter(row => variants.includes(String(row.code)))
    .filter(row => !(isIndexIdentity && /market_close_task:A股/.test(String(row.source || ''))))
    .map(normalizeDailyRow);
  const derived = ownPrivateRows.filter(row => variants.includes(String(row.code))).map(normalizeDailyRow);

  // F-01/F-02/F-07/F-09：保留可区分的身份缺口原因，并阻断全部价格回退（实时缓存、日价、持仓兜底）。
  if (identity && identity.unresolved) {
    if (identity.conflict === 'name_mismatch') return empty('identity_conflict');
    if (identity.conflict === 'missing_market_master') return empty('identity_master_missing');
    if (identity.conflict === 'identity_ambiguous') return empty('identity_ambiguous');
  }
  // F-08：主档未确认时，对真正选中的价格记录（实时缓存、共享日价、私有导入锚点、持仓缓存）逐行统一校验名称一致性；
  // 跨市场易混淆代码（5 位或 0 开头 6 位）在持仓名与价格名同时为空且无已确认主档时，同样返回 identity_master_missing。
  const unverifiedIdentity = Boolean(!identity || !identity.verified);
  const unverifiedWithName = Boolean(unverifiedIdentity && subjectName);
  const bareDigits = String(code || '').replace(/\D/g, '');
  const crossMarketShape = bareDigits.length === 5 || (bareDigits.length === 6 && bareDigits.startsWith('0'));
  const checkSelectedPriceRow = (row) => {
    if (!unverifiedIdentity || !row) return null;
    const rName = row.name ? String(row.name).trim() : '';
    if (subjectName) {
      if (rName) {
        return namesCompatible(subjectName, rName) ? null : 'identity_conflict';
      }
      return crossMarketShape ? 'identity_master_missing' : null;
    }
    if (!rName && crossMarketShape) {
      return 'identity_master_missing';
    }
    return null;
  };
  const checkSelectedDailyRow = checkSelectedPriceRow;
  if (unverifiedWithName) {
    const rawSameMarketCache = cacheRows.filter(row =>
      variants.includes(String(row.code))
      && normalizeMarket(row && row.market) === market
      && (!identity || !identity.exchange || exchangeOfQuoteRow(row) === identity.exchange)
      && row && row.name);
    if (rawSameMarketCache.length > 0 && rawSameMarketCache.every(row => !namesCompatible(subjectName, row.name))) {
      return empty('identity_conflict');
    }
  }

  // 行情缓存必须通过证券身份核对：同码股票与指数（000001.SZ / 000001.SH）只认各自映射。
  const marketCacheRows = cacheRows.filter(row =>
    variants.includes(String(row.code)) && cacheRowMatchesIdentity(row, identity, market, subjectName));
  const marketPositionRows = positionRows.filter(row => {
    if (!variants.includes(String(row.code)) || positionMarketOf(row) !== market) return false;
    // F-01：同账户同码多身份（股票 000001.SZ 与指数 000001.SH）不得互相借用 position_cache 参考价。
    if (identity && identity.verified) {
      if (row.instrument_id != null && identity.instrumentId != null && String(row.instrument_id) !== String(identity.instrumentId)) {
        return false;
      }
      if (identity.ambiguousCode && row.name && identity.name && !namesCompatible(row.name, identity.name)) {
        return false;
      }
      const rowAsset = assetClassHintOf(row);
      if (rowAsset && !assetClassAllowed(identity.assetClass, rowAsset)) {
        return false;
      }
    }
    return true;
  });
  // 明确退市债已没有后续行情：账户里保留的最后退市价是当前估值的唯一有效依据。
  // 只认本账户、本市场且为正价的持仓行，识别规则与净值归因/快照共用 delistedBond。
  // 历史模式不从当前持仓倒推价格，缺价仍按历史缺口处理。
  const fixedDelisted = mode === 'current' && market === 'CN'
    ? marketPositionRows.find(row => Number(row.quantity) > 0 && Number.isFinite(Number(row.price))
      && Number(row.price) > 0 && isDelistedBond(row, code))
    : null;
  if (!shared.length && !derived.length && !marketCacheRows.length && !marketPositionRows.length) {
    return empty(mode === 'historical' ? 'historical_price_not_recorded' : 'price_not_recorded');
  }

  let selected = null;
  let priceKind = null;
  let fromDaily = false;
  let previousCloseConfirmed = false;
  let marketState = null;

  // 退市固定价优先于遗留/过期日价：后者不能冒充当前收盘价，也不能把旧交易日套到最近应有收盘日。
  // 该价格不是市场收盘事实，不回写 daily_prices，只在当前模式作为本账户的有效估值。
  if (fixedDelisted) {
    selected = {
      price: Number(fixedDelisted.price), tradeDate: null, quoteAt: null,
      sourceRef: 'positions.price', quality: 'manual_delisted', revision: 0,
      priceKind: 'manual_delisted',
    };
    priceKind = 'manual_delisted';
  }

  if (mode === 'current' && isToday) {
    marketState = stateCache.get(`${market}|${asOf}|live`) || null;
  }

  // 盘中与盘中休息（午休/午后未开）都用当日最新有效报价；
  // #311：收盘后（after_close）若当日正式收盘价尚未写入 daily_prices，优先使用当日最后有效行情作为「收盘待确认」
  // 供页面估值使用，避免 15:00-15:30 收盘过渡期无故退回昨收价；同时保持 quality='candidate' / isTrustworthyPrice=false，
  // 绝不作为正式收盘价写入历史净值快照。
  const pickTodayCacheRow = () => {
    const todayCache = marketCacheRows
      .filter(row => row.price > 0)
      .filter(row => dateKey(row.quote_time) === asOf)
      .filter(row => !row.quote_time || new Date(row.quote_time).getTime() <= nowAt.getTime())
      .sort((a, b) => new Date(b.quote_time || b.fetched_at).getTime() - new Date(a.quote_time || a.fetched_at).getTime());
    return todayCache.length ? todayCache[0] : null;
  };
  const intraday = phase === 'in_session' || phase === 'break';
  if (!selected && mode === 'current' && marketState && marketState.status === 'open' && intraday) {
    const row = pickTodayCacheRow();
    if (row) {
      const cacheErr = checkSelectedPriceRow(row);
      if (cacheErr) return empty(cacheErr);
      selected = {
        price: Number(row.price), tradeDate: asOf, quoteAt: row.quote_time || row.fetched_at,
        sourceRef: `market_quote_cache:${row.source}`, quality: 'candidate', revision: 0,
        priceKind: phase === 'break' ? 'intraday_last' : 'realtime',
      };
      priceKind = selected.priceKind;
    }
  }

  let afterClosePendingStatus = null;
  if (!selected) {
    // 收盘/休市/历史：只认已落库的共享市场日价；
    // F-06：正式收盘价必须同时满足 quality='confirmed' 且 is_final=true；
    // 盘后过渡期若当日只有 candidate 或 is_final=false 的未确认日价，优先使用当日有效实时报价并标注收盘待确认，
    // 绝不把未确认日价提升为正式收盘价或完整估值。
    const dayRows = shared.filter(row => dateKey(row.date) === expectedCloseDate);
    const confirmedFinalRows = dayRows.filter(row => row.quality === 'confirmed' && row.is_final === true);
    const exact = pickBestByQuality(confirmedFinalRows);
    const unconfirmedExact = exact ? null : pickBestByQuality(dayRows);
    const isCurrentAfterClose = mode === 'current' && isToday && phase === 'after_close' && marketState && marketState.status === 'open';
    if (exact) {
      const exactErr = checkSelectedDailyRow(exact);
      if (exactErr) return empty(exactErr);
      selected = {
        price: Number(exact.price), tradeDate: dateKey(exact.date),
        quoteAt: exact.quote_at || null, sourceRef: exact.source || 'daily_prices',
        quality: exact.quality, isFinal: true, revision: Number(exact.revision || 1),
        priceKind: 'close',
      };
      priceKind = 'close';
      fromDaily = true;
    } else if (isCurrentAfterClose) {
      const row = pickTodayCacheRow();
      if (row) {
        const cacheErr = checkSelectedPriceRow(row);
        if (cacheErr) return empty(cacheErr);
        selected = {
          price: Number(row.price), tradeDate: asOf, quoteAt: row.quote_time || row.fetched_at,
          sourceRef: `market_quote_cache:${row.source}`, quality: 'candidate', isFinal: false, revision: 0,
          priceKind: 'after_close_pending',
        };
        priceKind = 'after_close_pending';
        afterClosePendingStatus = (closeJobStatus === 'failed' || closeJobStatus === 'degraded')
          ? 'close_update_failed'
          : (closeJobStatus === 'succeeded' ? 'close_price_missing' : 'close_updating');
      } else if (unconfirmedExact) {
        const unconfErr = checkSelectedDailyRow(unconfirmedExact);
        if (unconfErr) return empty(unconfErr);
        selected = {
          price: Number(unconfirmedExact.price), tradeDate: dateKey(unconfirmedExact.date),
          quoteAt: unconfirmedExact.quote_at || null, sourceRef: unconfirmedExact.source || 'daily_prices',
          quality: 'candidate', isFinal: false, revision: Number(unconfirmedExact.revision || 1),
          priceKind: 'after_close_pending',
        };
        priceKind = 'after_close_pending';
        afterClosePendingStatus = (closeJobStatus === 'failed' || closeJobStatus === 'degraded')
          ? 'close_update_failed'
          : (closeJobStatus === 'succeeded' ? 'close_price_missing' : 'close_updating');
        fromDaily = true;
      }
    } else if (unconfirmedExact) {
      const unconfErr = checkSelectedDailyRow(unconfirmedExact);
      if (unconfErr) return empty(unconfErr);
      selected = {
        price: Number(unconfirmedExact.price), tradeDate: dateKey(unconfirmedExact.date),
        quoteAt: unconfirmedExact.quote_at || null, sourceRef: unconfirmedExact.source || 'daily_prices',
        quality: unconfirmedExact.quality === 'confirmed' ? 'candidate' : unconfirmedExact.quality,
        isFinal: unconfirmedExact.is_final === true,
        revision: Number(unconfirmedExact.revision || 1),
        priceKind: 'close',
      };
      priceKind = 'close';
      fromDaily = true;
    }
    if (!selected) {
      const fallback = pickLatestBestByQuality(shared);
      if (fallback && Number(fallback.price) > 0) {
        const fbErr = checkSelectedDailyRow(fallback);
        if (fbErr) return empty(fbErr);
        selected = {
          price: Number(fallback.price), tradeDate: dateKey(fallback.date),
          quoteAt: fallback.quote_at || null, sourceRef: fallback.source || 'daily_prices',
          quality: 'stale_reference', revision: Number(fallback.revision || 1),
          priceKind: 'stale_close',
        };
        priceKind = 'stale_close';
        previousCloseConfirmed = Boolean(previousCloseDate && previousCloseDate === selected.tradeDate
          && fallback.quality === 'confirmed' && fallback.is_final === true);
      }
      fromDaily = Boolean(selected);
    }
  }

  if (!selected) {
    // 账户私有派生价（导入锚点固化价等）：仅本账户可用，且明确标为派生参考价，不构成完整估值。
    // F-08：同样执行逐行身份名称校验，禁止名称冲突或跨市场无名记录借私有锚点绕过。
    const anchor = pickLatestBestByQuality(derived);
    if (anchor && Number(anchor.price) > 0) {
      const anchorErr = checkSelectedPriceRow(anchor);
      if (anchorErr) return empty(anchorErr);
      selected = {
        price: Number(anchor.price), tradeDate: dateKey(anchor.date),
        quoteAt: anchor.quote_at || null, sourceRef: anchor.source || 'nav_import_anchor',
        quality: 'derived_reference', revision: Number(anchor.revision || 1),
        priceKind: 'derived_close',
      };
      priceKind = 'derived_close';
    }
  }

  if (!selected && mode === 'current') {
    // 最后兜底：内部持仓兼容价。只在完全没有行情证据时使用，且明确标为未核实参考价，
    // 不参与“完整估值”，也不作为收盘事实；必须使用已完成身份隔离与名称校验的 marketPositionRows。
    const cached = marketPositionRows.find(row => row.price > 0);
    if (cached) {
      const posErr = checkSelectedPriceRow(cached);
      if (posErr) return empty(posErr);
      selected = {
        price: Number(cached.price), tradeDate: null, quoteAt: null,
        sourceRef: 'positions.price', quality: 'unverified_reference', revision: 0,
        priceKind: 'position_cache',
      };
      priceKind = 'position_cache';
    }
  }

  if (!selected) {
    if (marketState && marketState.status === 'unknown') return empty('market_calendar_unknown');
    if (expectedCloseDate == null) return empty('expected_close_date_unknown');
    if (mode === 'historical') return empty('historical_price_not_recorded');
    return empty('no_qualified_price');
  }

  // 冲突只针对“本次选中的那个交易日”：更早日期历史价不一致属于历史审计，
  // 不应当把当前已经一致的估值标成不完整。
  const conflict = fromDaily && selected.tradeDate
    ? detectConflictOnDate(code, market, shared, selected.tradeDate, selected.quality)
    : null;

  const hasConfirmedPreviousClose = previousCloseConfirmed && !conflict
    && !detectConflictOnDate(code, market, shared, selected.tradeDate, 'confirmed');
  let closeConfirmationStatus = afterClosePendingStatus;
  if (!closeConfirmationStatus && hasConfirmedPreviousClose) {
    if (phase !== 'after_close') closeConfirmationStatus = 'intraday_quote_pending';
    else if (closeJobStatus === 'failed' || closeJobStatus === 'degraded') closeConfirmationStatus = 'close_update_failed';
    else if (closeJobStatus === 'succeeded') closeConfirmationStatus = 'close_price_missing';
    else closeConfirmationStatus = 'close_updating';
  }
  const reasonCodes = [];
  if (selected.priceKind === 'stale_close') reasonCodes.push('price_date_before_expected_close');
  if (selected.priceKind === 'derived_close') reasonCodes.push('price_derived_from_import_anchor');
  if (selected.quality === 'manual_delisted') reasonCodes.push('price_manual_delisted');
  if (selected.quality === 'unverified_reference') reasonCodes.push('price_unverified_reference');
  if (selected.quality === 'legacy_unverified') reasonCodes.push('price_legacy_unverified');
  if (conflict) reasonCodes.push('cross_account_price_conflict');

  // 退市固定价没有可核实的交易日，也没有“应有收盘日”：两者都留空，不能借用普通证券的日期。
  const resolvedExpectedCloseDate = selected.quality === 'manual_delisted' ? null : expectedCloseDate;

  return {
    conflict,
    price: {
      code,
      price: selected.price,
      currency,
      priceKind,
      tradeDate: selected.tradeDate,
      quoteAt: selected.quoteAt,
      sourceRef: selected.sourceRef,
      quality: selected.quality,
      isFinal: selected.isFinal === true,
      revision: selected.revision,
      expectedCloseDate: resolvedExpectedCloseDate,
      closeConfirmationStatus,
      market,
      instrumentId: identity && identity.verified ? identity.instrumentId : null,
      canonicalCode: identity && identity.verified ? (identity.canonicalCode || null) : null,
      verifiedExchange: identity && identity.verified ? (identity.exchange || null) : null,
      labelCorrected: Boolean(identity && identity.labelCorrected),
      reasonCodes,
    },
  };
}

function normalizeDailyRow(row) {
  const quality = String(row.quality || 'legacy_unverified');
  return {
    ...row,
    quality: quality === 'anchor_carry_forward' ? 'derived_reference' : quality,
  };
}

// 指定交易日上的价格冲突：同一证券同一交易日，不同账户给出不同价格即算未解决。
// 只与选中价格同一资格档次的行比较（已确认与已确认比较），避免候选价把确认价拖成冲突。
// 冲突结果只描述市场事实本身（有哪些价格），**不带出任何账户或用户标识**：
// 账户接口不能因为核对公开行情而泄露别人的持仓关联信息。
function detectConflictOnDate(code, market, rows, date, quality) {
  const tier = quality === 'confirmed' ? 'confirmed' : 'unconfirmed';
  const prices = new Set();
  for (const row of rows) {
    if (dateKey(row.date) !== date) continue;
    if (!(Number(row.price) > 0)) continue;
    const rowTier = row.quality === 'confirmed' ? 'confirmed' : 'unconfirmed';
    if (rowTier !== tier) continue;
    prices.add(Number(row.price));
  }
  if (prices.size < 2) return null;
  return { code, market, date, priceCount: prices.size, prices: [...prices].sort((a, b) => a - b) };
}

// 历史投影选价（纯函数）：目标日已有落库价就用它；否则在“当日市场确有交易”的历史候选里取最近一条。
// 市场状态必须由调用方用已落库日历给出，禁止在这里猜开市。
// 与当前模式共用同一支算法，避免历史重算与实时估值各写一套价格选择。
function selectHistoricalClosePrice({ exactPrice, candidates, targetDate, marketStatus, tradingStatusOf }) {
  if (marketStatus === 'open') {
    return exactPrice > 0 ? { price: exactPrice, date: targetDate, priceKind: 'close' } : null;
  }
  if (marketStatus !== 'closed') return null;
  for (let index = candidates.length - 1; index >= 0; index--) {
    const candidate = candidates[index];
    if (candidate.date >= targetDate || !(candidate.price > 0)) continue;
    if (tradingStatusOf(candidate.date) === 'open') {
      return { price: candidate.price, date: candidate.date, priceKind: 'close' };
    }
  }
  return null;
}

// 停牌参考估值：只使用已核验的不复权终盘成交价，且该价之后的每个开市日均有停牌证据。
// 真实成交日与估值日分开返回；退市日、日历/分区不完整、来源冲突均不兜底。
function suspensionRequest({ code, market, candidate, targetDate }) {
  const actualDate = dateKey(candidate && candidate.date);
  const target = dateKey(targetDate);
  const evidence = candidate && candidate.evidence || {};
  const isUnadjusted = evidence.price_adjust === 'none' || evidence.terminalEvidence === 'unadjusted_bar_match';
  if (market !== 'CN' || !/^\d{6}$/.test(String(code || '')) || !actualDate || !target || actualDate >= target ||
      !(Number(candidate && candidate.price) > 0) || candidate.quality !== 'confirmed' ||
      candidate.isFinal !== true || !candidate.source || PRIVATE_SOURCES.includes(candidate.source) || !isUnadjusted) return null;
  const canonical = canonicalizeSecurityCode(code, 'stock');
  if (!canonical) return null;
  return { canonical, actual_date: actualDate, target_date: target, code: String(code),
    price: Number(candidate.price), source: candidate.source };
}
function suspensionResult(request, row) {
  if (!row || Number(row.calendar_days) <= 0 || Number(row.known_days) !== Number(row.calendar_days) ||
      Number(row.open_days) <= 0 || Number(row.verified_days) !== Number(row.open_days) || row.no_price_conflict !== true) return null;
  return { code: request.code, price: request.price, priceKind: 'suspension_reference', tradeDate: request.actual_date,
    asOfDate: request.target_date, sourceRef: request.source, instrumentId: row.instrument_id,
    suspensionThrough: request.target_date, suspensionOpenDays: Number(row.open_days) };
}
async function resolveSuspendedReference({ code, market, candidate, targetDate, query, cache }) {
  const request = suspensionRequest({ code, market, candidate, targetDate });
  if (!request) return null;
  const { canonical, actual_date: actualDate, target_date: target } = request;
  const key = `${canonical}|${actualDate}|${target}|${Number(candidate.price)}`;
  if (cache && cache.has(key)) return cache.get(key);
  const load = async () => {
    try {
      const result = await repository.inspectSuspensionInterval(
        [canonical, actualDate, target, Number(candidate.price), String(code), PRIVATE_SOURCES],
        query ? { query } : undefined);
      return suspensionResult(request, result.rows[0]);
    } catch (_) {
      return null;
    }
  };
  const pending = load();
  if (cache) cache.set(key, pending);
  return pending;
}

async function resolveSuspendedReferencesBatch(inputs, query) {
  const requests = [];
  inputs.forEach((input, id) => {
    const request = suspensionRequest(input);
    if (request) requests.push({ ...request, id });
  });
  const results = new Map();
  if (!requests.length) return results;
  const requestsById = new Map(requests.map(request => [request.id, request]));
  try {
    const { rows } = await repository.inspectSuspensionIntervals(requests, PRIVATE_SOURCES, query ? { query } : undefined);
    for (const row of rows) {
      const request = requestsById.get(row.id);
      const reference = request && suspensionResult(request, row);
      if (reference) results.set(row.id, reference);
    }
  } catch (_) { /* 查询失败不得把停牌证据视为完整 */ }
  return results;
}

async function loadSwapReferenceCandidates(username, accountName, query) {
  try {
    const { rows } = await repository.listSwapReferenceCandidates(username, accountName, query ? { query } : undefined);
    return rows;
  } catch (_) { return []; }
}
function resolveSwapReference({ code, market, quantity, valuationDate, expectedCloseDate, candidates }) {
  if (market !== 'CN' || !(Number(quantity)>0) || !expectedCloseDate || !valuationDate) return null;
  const matches=(candidates||[]).filter(row => row.source_code===String(code) &&
    Number(row.source_quantity)===Number(quantity) && row.price_date===expectedCloseDate &&
    row.delist_date<=valuationDate && valuationDate<row.execution_date && Number(row.target_quantity)>0 && Number(row.target_price)>0);
  if (matches.length!==1) return null;
  const row=matches[0];
  return {code:String(code),price:Number(row.target_price)*Number(row.target_quantity)/Number(row.source_quantity),
    priceKind:'swap_reference',estimated:true,targetCode:row.target_code,targetQuantity:Number(row.target_quantity),
    targetPrice:Number(row.target_price),tradeDate:row.price_date,asOfDate:valuationDate,
    settlementDate:row.settlement_date,executionDate:row.execution_date,evidenceDate:row.evidence_date,
    documentId:row.evidence_document_id,settlementId:row.settlement_id,sourceRef:row.price_source};
}

module.exports = {
  resolveEffectivePrices,
  buildInstrumentIndex,
  resolveSubjectIdentity,
  namesCompatible,
  subjectLookupKey,
  priceKey,
  marketFromSource,
  dailyRowMarketOf,
  priceRowMarket,
  normalizeMarket,
  selectHistoricalClosePrice,
  resolveSuspendedReference,
  resolveSuspendedReferencesBatch,
  loadSwapReferenceCandidates,
  resolveSwapReference,
  sessionPhase,
  expectedCloseDateFor,
  marketOf,
  dateKey,
  shanghaiClock,
  POLICY_VERSION,
  QUALITY_RANK,
  PRIVATE_SOURCES,
  codeVariants,
  pickBestByQuality,
  detectConflictOnDate,
};

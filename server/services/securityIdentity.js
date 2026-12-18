// ========== 导入证券身份解析 ==========
// 大模型/Excel 可能把港股五位代码（如 00358）补成六位数字（000358）。
// 六位数字单靠前缀无法和 A 股区分，因此只在 core.instruments 主档能核对时修正。
const classifyCode = require('../../public/js/code-classify');
const { pool } = require('../db/connection');

// 运行时供应商代码解析缓存：映射表是事实来源，进程缓存只承担降压，不能成为第二份主档。
const IDENTIFIER_CACHE_TTL_MS = 10 * 60 * 1000;
const IDENTIFIER_CACHE_MAX = 5000;
const identifierCache = new Map();

function cacheKey(parts) { return parts.map(value => String(value == null ? '' : value).trim().toUpperCase()).join('|'); }

function readIdentifierCache(key) {
  const entry = identifierCache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) { identifierCache.delete(key); return undefined; }
  // Map 作为一个轻量 LRU，命中后移到队尾。
  identifierCache.delete(key);
  identifierCache.set(key, entry);
  return entry.value;
}

function writeIdentifierCache(key, value) {
  identifierCache.delete(key);
  identifierCache.set(key, { value, expiresAt: Date.now() + IDENTIFIER_CACHE_TTL_MS });
  while (identifierCache.size > IDENTIFIER_CACHE_MAX) identifierCache.delete(identifierCache.keys().next().value);
  return value;
}

function cleanCode(rawCode) {
  return String(rawCode == null ? '' : rawCode).trim().toUpperCase()
    .replace(/\.(SH|SZ|BJ|HK|US)$/i, '')
    .replace(/^(SH|SZ|BJ|HK|US)/i, '');
}

function plainCode(value) {
  return String(value == null ? '' : value).replace(/\D/g, '');
}

function nameKey(value) {
  return String(value == null ? '' : value).trim().replace(/\s+/g, '');
}

function uniqueRows(rows) {
  const seen = new Map();
  for (const row of rows || []) {
    if (row && row.canonical_code) seen.set(String(row.canonical_code), row);
  }
  return [...seen.values()];
}

function isHongKong(row) {
  return String(row && row.market || '').toUpperCase() === 'HK'
    || String(row && row.exchange_code || '').toUpperCase() === 'HKEX'
    || String(row && row.currency_code || '').toUpperCase() === 'HKD';
}

function identityFromRow(row) {
  const code = classifyCode.normalizeCode(row.canonical_code, row.name);
  const info = classifyCode(code, row.name);
  if (!info) return null;
  return {
    code,
    name: row.name || code,
    type: info.type,
    subtype: info.subtype,
    market: info.market,
    quote_currency: row.currency_code || (info.isHK ? 'HKD' : 'CNY')
  };
}

function chooseHongKongRow(rawCode, rawName, rows) {
  const code = cleanCode(rawCode);
  if (!/^\d{6}$/.test(code) || code[0] !== '0') return null;

  const hkCode = code.slice(1);
  const key = nameKey(rawName);
  const candidates = uniqueRows(rows);
  const hkByCode = candidates.filter(row => isHongKong(row) && plainCode(row.canonical_code) === hkCode);
  const hkByName = key ? candidates.filter(row => isHongKong(row) && nameKey(row.name) === key) : [];
  const rawCodeRows = candidates.filter(row => !isHongKong(row) && plainCode(row.canonical_code) === code);
  const rawNameRows = key ? candidates.filter(row => !isHongKong(row) && nameKey(row.name) === key) : [];

  // 名称和去掉一位补零后的港股代码同时命中时，优先级最高。
  const namedCodeMatch = hkByName.filter(row => plainCode(row.canonical_code) === hkCode);
  if (namedCodeMatch.length === 1) return namedCodeMatch[0];
  // 名称为空时才允许仅凭唯一港股代码修正；有名称必须先命中港股名称，避免老 A 股主档缺失时误改。
  if (hkByCode.length === 1 && rawCodeRows.length === 0 && !key) return hkByCode[0];
  return null;
}

// executor 仅用于测试或账本事务复用；默认读取统一证券主档。
async function resolveAmbiguousSecurity(rawCode, rawName, executor) {
  const code = cleanCode(rawCode);
  if (!/^\d{6}$/.test(code) || code[0] !== '0') return null;

  const query = executor || pool.query.bind(pool);
  try {
    const hkCode = code.slice(1);
    const key = nameKey(rawName);
    const result = await query(
      `SELECT canonical_code, name, market, exchange_code, currency_code
         FROM core.instruments
        WHERE regexp_replace(canonical_code, '\\D', '', 'g') = ANY($1::text[])
           OR regexp_replace(name, '[[:space:]]+', '', 'g') = ANY($2::text[])`,
      [[code, hkCode], key ? [key] : []]
    );
    const row = chooseHongKongRow(rawCode, rawName, result.rows);
    return row ? identityFromRow(row) : null;
  } catch (_) {
    // 主档不可用时保持旧规则，不阻断导入或交易入账。
    return null;
  }
}

function normalizeInstrumentName(value) {
  return String(value == null ? '' : value)
    .trim()
    .replace(/\s+/g, '')
    .toUpperCase()
    .replace(/^(\*?ST|XD|XR|DR|N|C)+/, '')
    .replace(/[-－—]?(A股|B股|H股|港股|退)$/i, '');
}

function isSeedPlaceholderName(value) {
  return /^测试(正股|转债|基金|股票|标的)/.test(String(value == null ? '' : value).trim());
}

function namesCompatible(a, b) {
  const na = normalizeInstrumentName(a);
  const nb = normalizeInstrumentName(b);
  if (!na || !nb) return true;
  return na === nb || na.includes(nb) || nb.includes(na);
}

function canonicalOfImportCode(rawCode, rawName) {
  const s = String(rawCode == null ? '' : rawCode).trim().toUpperCase();
  if (!s) return '';
  if (/^\d{5,6}\.(SH|SZ|BJ|HK)$/.test(s)) return s;
  const prefixMatch = /^(SH|SZ|BJ|HK)(\d{5,6})$/.exec(s);
  if (prefixMatch) return `${prefixMatch[2]}.${prefixMatch[1]}`;
  const info = classifyCode(s, rawName);
  if (info && info.market && /^(sh|sz|bj|hk)$/i.test(info.market)) {
    const codePart = info.code || classifyCode.normalizeCode(s, rawName) || s;
    return `${String(codePart).toUpperCase()}.${info.market.toUpperCase()}`;
  }
  return String(classifyCode.normalizeCode(s, rawName) || '').trim().toUpperCase();
}

async function detectCodeNameConflicts(items, query, options = {}) {
  const codeSet = new Set();
  const nameSet = new Set();
  for (const item of items) {
    if (!item || !item.code || !item.name) continue;
    const checkCode = item._rawCodeForConflict || item.raw_code || item.code;
    const digits = plainCode(checkCode);
    const canonDigits = plainCode(canonicalOfImportCode(checkCode, item.name));
    const nm = nameKey(item.name);
    if (digits) codeSet.add(digits);
    if (canonDigits) codeSet.add(canonDigits);
    if (nm) nameSet.add(nm);
  }
  if (!codeSet.size || !nameSet.size) return items;

  let rows = [];
  try {
    const result = await query(
      `SELECT canonical_code, name, market, exchange_code, currency_code
         FROM core.instruments
        WHERE regexp_replace(canonical_code, '\\D', '', 'g') = ANY($1::text[])
           OR regexp_replace(name, '[[:space:]]+', '', 'g') = ANY($2::text[])`,
      [[...codeSet], [...nameSet]]
    );
    rows = uniqueRows(result && result.rows).filter(row => row.name && !isSeedPlaceholderName(row.name));
  } catch (err) {
    if (options && options.throwOnError) {
      const wrapped = new Error('主档名称核对失败，请稍后重试');
      wrapped.status = 503;
      wrapped.cause = err;
      throw wrapped;
    }
    return items;
  }
  if (!rows.length) return items;

  return items.map(item => {
    if (!item || !item.code || !item.name) return item;
    const checkCode = item._rawCodeForConflict || item.raw_code || item.code;
    const digits = plainCode(checkCode);
    if (!digits) return item;
    const targetCanonical = canonicalOfImportCode(checkCode, item.name);
    const hasExplicitExchange = /\.(SH|SZ|BJ|HK)$/i.test(targetCanonical);
    const codeRows = rows.filter(row => {
      const rowCanon = String(row.canonical_code || '').trim().toUpperCase();
      if (hasExplicitExchange) return rowCanon === targetCanonical;
      return plainCode(rowCanon) === digits;
    });
    const nameCandidates = rows
      .filter(row => row.name && namesCompatible(row.name, item.name))
      .map(row => row.canonical_code);
    if (!codeRows.length) {
      const plainRows = hasExplicitExchange
        ? rows.filter(row => plainCode(row.canonical_code) === digits && row.name)
        : [];
      if (plainRows.length > 0) {
        return {
          ...item,
          _identityConflict: {
            code: item.code,
            codeName: `${plainRows[0].canonical_code}（${plainRows[0].name}）`,
            itemName: String(item.name).trim(),
            nameCandidates,
          },
        };
      }
      if (hasExplicitExchange && nameCandidates.length > 0) {
        return {
          ...item,
          _identityConflict: {
            code: item.code,
            codeName: '主档无此交易所代码',
            itemName: String(item.name).trim(),
            nameCandidates,
          },
        };
      }
      return item;
    }
    if (codeRows.some(row => namesCompatible(row.name, item.name))) return item;
    return {
      ...item,
      _identityConflict: {
        code: item.code,
        codeName: codeRows[0].name,
        itemName: String(item.name).trim(),
        nameCandidates,
      },
    };
  });
}

function buildNameCandidate(row) {
  const canonical = String(row.canonical_code || row.ts_code || '').trim().toUpperCase();
  const bareCode = cleanCode(canonical);
  if (!bareCode) return null;
  const rawName = String(row.name || '').trim();
  const cls = classifyCode(canonical || bareCode, rawName) || {};
  const isHk = String(row.market || '').toUpperCase() === 'HK' || /\.HK$/i.test(canonical) || !!cls.isHK;
  const code = isHk ? bareCode.padStart(5, '0') : (/^\d+$/.test(bareCode) ? bareCode.padStart(6, '0') : bareCode);
  const market = isHk ? 'HK' : (cls.market === 'us' ? 'US' : 'CN');
  const marketLabel = isHk ? '港股' : (cls.marketLabel || (canonical.endsWith('.SH') ? '沪市' : canonical.endsWith('.BJ') ? '京市' : '深市'));
  const rawData = row.raw_data && typeof row.raw_data === 'object' ? row.raw_data : {};
  const isHkConnect = isHk && Boolean(
    rawData.is_hk_connect || rawData.hk_connect || rawData.southbound ||
    rawData.isSouthbound || rawData.stock_connect || row.is_hk_connect
  );
  return {
    code,
    canonicalCode: canonical || (isHk ? `${code}.HK` : code),
    name: rawName,
    market,
    marketLabel,
    type: cls.type || (row.asset_class === 'convertible_bond' ? '债权' : '股权'),
    subtype: cls.subtype || (row.asset_class === 'convertible_bond' ? '可转债' : (row.asset_class === 'fund' ? 'ETF' : '股票')),
    quote_currency: isHk ? 'HKD' : 'CNY',
    isHkConnect,
  };
}

async function searchSecuritiesByName(rawQuery, options = {}, executor) {
  const q = String(rawQuery == null ? '' : rawQuery).trim();
  if (!q) return [];
  const limit = Math.min(20, Math.max(1, Number(options.limit) || 10));
  const query = executor || pool.query.bind(pool);
  const exactKey = nameKey(q);
  const likePattern = `%${q}%`;
  const byKey = new Map();

  const pushCandidate = (cand) => {
    if (!cand || !cand.code) return;
    const key = `${cand.market}|${cand.code}`;
    const prev = byKey.get(key);
    if (!prev || (cand.isHkConnect && !prev.isHkConnect)) {
      byKey.set(key, cand);
    }
  };

  try {
    const coreRes = await query(
      `SELECT canonical_code, name, asset_class, market, raw_data
         FROM core.instruments
        WHERE name IS NOT NULL AND TRIM(name) <> ''
          AND asset_class IN ('stock', 'convertible_bond', 'fund')
          AND (REPLACE(UPPER(TRIM(name)), ' ', '') = $1 OR name ILIKE $2)
        ORDER BY CASE WHEN REPLACE(UPPER(TRIM(name)), ' ', '') = $1 THEN 0
                      WHEN name ILIKE $3 THEN 1 ELSE 2 END,
                 CASE WHEN market = 'CN' THEN 0 ELSE 1 END,
                 canonical_code ASC
        LIMIT $4`,
      [exactKey, likePattern, `${q}%`, limit * 2]
    );
    (coreRes.rows || []).forEach(r => pushCandidate(buildNameCandidate(r)));
  } catch (_) {}

  try {
    const tsRes = await query(
      `SELECT ts_code AS canonical_code, name, 'stock' AS asset_class, 'CN' AS market
         FROM market_instruments
        WHERE name IS NOT NULL AND TRIM(name) <> ''
          AND (REPLACE(UPPER(TRIM(name)), ' ', '') = $1 OR name ILIKE $2)
        ORDER BY CASE WHEN REPLACE(UPPER(TRIM(name)), ' ', '') = $1 THEN 0
                      WHEN name ILIKE $3 THEN 1 ELSE 2 END,
                 ts_code ASC
        LIMIT $4`,
      [exactKey, likePattern, `${q}%`, limit]
    );
    (tsRes.rows || []).forEach(r => pushCandidate(buildNameCandidate(r)));
  } catch (_) {}

  const list = [...byKey.values()];
  list.sort((a, b) => {
    const aExact = nameKey(a.name) === exactKey ? 0 : (a.name.startsWith(q) ? 1 : 2);
    const bExact = nameKey(b.name) === exactKey ? 0 : (b.name.startsWith(q) ? 1 : 2);
    if (aExact !== bExact) return aExact - bExact;
    return String(a.code).localeCompare(String(b.code));
  });
  return list.slice(0, limit);
}

async function resolveSecurityByName(rawName, hints = {}, executor) {
  const cleanedName = String(rawName == null ? '' : rawName)
    .replace(/(沪港通|深港通|港股通)/g, '')
    .trim();
  if (!cleanedName) return { matched: null, ambiguous: false, candidates: [] };
  const exactKey = nameKey(cleanedName);
  const all = await searchSecuritiesByName(cleanedName, { limit: 10 }, executor);
  const exact = all.filter(c => nameKey(c.name) === exactKey);
  const poolList = exact.length ? exact : [];
  if (poolList.length === 1) {
    return { matched: poolList[0], ambiguous: false, candidates: poolList };
  }
  if (poolList.length > 1) {
    const rawHint = String(hints.marketHint || hints.market_hint || '').trim().toUpperCase();
    const rawCur = String(hints.currency || hints.quote_currency || '').trim().toUpperCase();
    const wantHk = hints.hkConnect === true || hints.hk_connect === true || rawHint === 'HK' || rawHint === '港股' || rawCur === 'HKD'
      || /(沪港通|深港通|港股通)/.test(String(rawName || ''));
    const wantCn = ['CN', 'SH', 'SZ', 'BJ', '沪市', '深市', '京市'].includes(rawHint) || rawCur === 'CNY';
    if (wantHk) {
      const hkList = poolList.filter(c => c.market === 'HK');
      if (hkList.length === 1) return { matched: hkList[0], ambiguous: false, candidates: poolList };
    }
    if (wantCn && !wantHk) {
      const cnList = poolList.filter(c => c.market === 'CN');
      if (cnList.length === 1) return { matched: cnList[0], ambiguous: false, candidates: poolList };
    }
    return { matched: null, ambiguous: true, candidates: poolList };
  }
  return { matched: null, ambiguous: false, candidates: all.slice(0, 6) };
}

async function normalizeImportedItems(items, executor) {
  const list = Array.isArray(items) ? items : [];
  const query = executor || pool.query.bind(pool);
  const resolved = new Map();
  const nameResolvedCache = new Map();
  for (const item of list) {
    if (!item) continue;
    const rawName = String(item.name == null ? '' : item.name).trim();
    if (!item.code) {
      if (!rawName) continue;
      const nKey = [
        nameKey(rawName),
        String(item.market_hint || '').toUpperCase(),
        String(item.currency || '').toUpperCase(),
        item.hk_connect ? '1' : '0',
      ].join('\u0000');
      if (!nameResolvedCache.has(nKey)) {
        nameResolvedCache.set(nKey, await resolveSecurityByName(rawName, {
          marketHint: item.market_hint,
          currency: item.currency,
          hkConnect: item.hk_connect,
        }, query));
      }
      continue;
    }
    const rawCode = String(item.raw_code || item.code).trim();
    const key = cleanCode(rawCode) + '\u0000' + nameKey(rawName);
    if (!resolved.has(key)) resolved.set(key, await resolveAmbiguousSecurity(rawCode, rawName, query));
  }

  const normalized = list.map(item => {
    if (!item) return item;
    const rawName = String(item.name == null ? '' : item.name).trim();
    if (!item.code) {
      if (!rawName) return item;
      const nKey = [
        nameKey(rawName),
        String(item.market_hint || '').toUpperCase(),
        String(item.currency || '').toUpperCase(),
        item.hk_connect ? '1' : '0',
      ].join('\u0000');
      const byName = nameResolvedCache.get(nKey);
      if (byName && byName.matched) {
        const m = byName.matched;
        return {
          ...item,
          _rawCodeForConflict: m.code,
          code: m.code,
          name: rawName.replace(/(沪港通|深港通|港股通)/g, '').trim() || m.name,
          type: m.type,
          market: m.marketLabel,
          subtype: m.subtype,
          quote_currency: item.currency || m.quote_currency,
          nameResolved: true,
        };
      }
      if (byName && Array.isArray(byName.candidates) && byName.candidates.length > 0) {
        return {
          ...item,
          ambiguousMarket: !!byName.ambiguous,
          codeCandidates: byName.candidates,
        };
      }
      return item;
    }
    const rawCode = String(item.raw_code || item.code).trim();
    const key = cleanCode(rawCode) + '\u0000' + nameKey(rawName);
    const identity = resolved.get(key);
    if (!identity) return { ...item, _rawCodeForConflict: rawCode, code: classifyCode.normalizeCode(rawCode, rawName) };
    return {
      ...item,
      _rawCodeForConflict: identity.code,
      code: identity.code,
      name: rawName || identity.name,
      type: identity.type,
      subtype: identity.subtype,
      market: identity.market,
      quote_currency: identity.quote_currency
    };
  });
  const checked = await detectCodeNameConflicts(normalized, query);
  return checked.map(item => {
    if (!item || typeof item !== 'object') return item;
    if (!Object.prototype.hasOwnProperty.call(item, '_rawCodeForConflict') && !Object.prototype.hasOwnProperty.call(item, 'raw_code')) return item;
    const copy = { ...item };
    delete copy._rawCodeForConflict;
    delete copy.raw_code;
    return copy;
  });
}

function normalizedCanonicalCode(value) {
  const text = String(value == null ? '' : value).trim().toUpperCase();
  return text || null;
}

// 按统一主档规则校验并生成标准代码。即使输入带了交易所后缀，也不能盲目信任；
// 例如 920002.SH 必须纠正为 920002.BJ，600519.BJ 必须纠正为 600519.SH。
function canonicalizeSecurityCode(rawCode, assetClass = 'stock') {
  const text = normalizedCanonicalCode(rawCode);
  if (!text) return null;
  const digits = text.replace(/\D/g, '');
  if (!/^\d{5,6}$/.test(digits)) return text;
  if (digits.length === 5 && assetClass === 'stock') return `${digits.padStart(5, '0')}.HK`;
  const code = digits.padStart(6, '0');
  if (assetClass === 'convertible_bond') return `${code}${/^11/.test(code) ? '.SH' : '.SZ'}`;
  if (assetClass === 'stock' || assetClass === 'fund') {
    // 市场后缀统一读取前后端共用的代码分类规则，基金/ETF/REITs、B股和北交所不再各写一套前缀。
    const info = classifyCode(code);
    const shIndexOverride = /^00\d{4}\.SH$/i.test(text);
    const suffix = shIndexOverride ? 'SH'
      : info && (info.market === 'sh' || info.market === 'kcb') ? 'SH'
      : info && info.market === 'bj' ? 'BJ' : 'SZ';
    return `${code}.${suffix}`;
  }
  return text;
}

async function resolveCanonicalCode(rawCode, assetClass = 'stock', executor) {
  return canonicalizeSecurityCode(rawCode, assetClass);
}

async function resolveInstrument({ instrumentId = null, canonicalCode = null, sourceCode = null, identifierType = null, identifierValue = null } = {}, executor) {
  const id = Number.isSafeInteger(Number(instrumentId)) && Number(instrumentId) > 0 ? Number(instrumentId) : null;
  const canonical = normalizedCanonicalCode(canonicalCode);
  const source = sourceCode ? String(sourceCode).trim().toLowerCase() : null;
  const type = identifierType ? String(identifierType).trim() : null;
  const value = identifierValue == null ? null : String(identifierValue).trim();
  if (!id && !canonical && !(source && type && value)) return null;
  const key = cacheKey(['instrument', id || '', canonical || '', source || '', type || '', value || '']);
  const cached = readIdentifierCache(key);
  if (cached !== undefined) return cached;
  const query = executor || pool.query.bind(pool);
  let result;
  if (id) {
    result = await query(
      `SELECT instrument_id,canonical_code,name,asset_class,market,exchange_code,currency_code
         FROM core.instruments WHERE instrument_id=$1 LIMIT 1`, [id]
    );
  } else if (canonical) {
    result = await query(
      `SELECT instrument_id,canonical_code,name,asset_class,market,exchange_code,currency_code
         FROM core.instruments WHERE upper(canonical_code)=upper($1) LIMIT 1`, [canonical]
    );
  } else {
    result = await query(
      `SELECT i.instrument_id,i.canonical_code,i.name,i.asset_class,i.market,i.exchange_code,i.currency_code
         FROM core.instrument_identifiers x
         JOIN core.instruments i ON i.instrument_id=x.instrument_id
         JOIN ops.data_sources d ON d.source_id=x.source_id
        WHERE lower(d.source_code)=lower($1) AND x.identifier_type=$2
          AND upper(x.identifier_value)=upper($3)
          AND (x.valid_from IS NULL OR x.valid_from<=CURRENT_DATE)
          AND (x.valid_to IS NULL OR x.valid_to>=CURRENT_DATE)
        ORDER BY x.valid_from DESC NULLS LAST,x.identifier_id DESC LIMIT 2`, [source, type, value]
    );
    if (result.rows.length > 1) throw new Error(`供应商代码映射存在歧义：${source}/${type}/${value}`);
  }
  return writeIdentifierCache(key, result.rows[0] || null);
}

// 供应商代码派生规则表：每家供应商需要什么形态的代码，在这里声明一次。
// 派生函数只查表，不再按供应商名写 if 链——新增一家供应商只需加一条规则。
const PROVIDER_IDENTIFIER_RULES = [
  { source: 'tushare', type: 'ts_code', derive: ({ canonical }) => canonical },
  { source: 'tencent', type: 'quote_symbol', needsCode: true, derive: ({ canonical }) => {
    const { describeTencentCode } = require('./tencentQuote');
    return describeTencentCode(canonical)?.symbol || null;
  } },
  { source: 'eastmoney', type: 'f10_code', needsCode: true, derive: ({ exchange, bare }) => `${exchange}${bare}` },
  { source: 'eastmoney', type: 'guba_code', needsCode: true, derive: ({ bare }) => bare },
  { source: 'lixinger_official', type: 'stock_code', needsCode: true,
    derive: ({ exchange, bare }) => (['SH', 'SZ', 'BJ'].includes(exchange) ? bare : null) },
  { source: 'sina', type: 'symbol', needsCode: true, derive: ({ exchange, bare }) => `${exchange.toLowerCase()}${bare}` },
  { source: 'xueqiu', type: 'symbol', needsCode: true, derive: ({ exchange, bare }) => `${exchange}${bare}` },
];

const PROVIDER_IDENTIFIER_RULE_INDEX = new Map(
  PROVIDER_IDENTIFIER_RULES.map(rule => [`${rule.source}:${rule.type}`, rule])
);

function deriveProviderIdentifier(canonicalCode, sourceCode, identifierType) {
  const canonical = normalizedCanonicalCode(canonicalCode);
  const source = String(sourceCode || '').trim().toLowerCase();
  const type = String(identifierType || '').trim();
  if (!canonical) return null;
  const rule = PROVIDER_IDENTIFIER_RULE_INDEX.get(`${source}:${type}`);
  if (!rule) return null;
  const match = canonical.match(/^(\d{5,6})\.(SH|SZ|BJ|HK)$/i);
  const bare = match ? match[1] : null;
  const exchange = match ? match[2].toUpperCase() : null;
  // 需要拆前缀的规则：标准代码不带交易所后缀时无法派生，不猜。
  if (rule.needsCode && !bare) return null;
  return rule.derive({ canonical, bare, exchange }) || null;
}

async function resolveProviderIdentifier({ instrumentId = null, canonicalCode = null, sourceCode, identifierType, identifierValue = null } = {}, executor) {
  const source = String(sourceCode || '').trim().toLowerCase();
  const type = String(identifierType || '').trim();
  if (!source || !type) return null;
  const inputValue = identifierValue == null ? null : String(identifierValue).trim();
  const key = cacheKey(['provider', instrumentId || '', canonicalCode || '', source, type, inputValue || '']);
  const cached = readIdentifierCache(key);
  if (cached !== undefined) return cached;
  const query = executor || pool.query.bind(pool);
  let instrument = await resolveInstrument({ instrumentId, canonicalCode, sourceCode: inputValue ? source : null, identifierType: inputValue ? type : null, identifierValue: inputValue }, query);
  if (!instrument && inputValue) return writeIdentifierCache(key, null);
  if (!instrument) return writeIdentifierCache(key, null);
  const existing = await query(
    `SELECT x.identifier_value,x.valid_from,x.valid_to,d.source_code
       FROM core.instrument_identifiers x JOIN ops.data_sources d ON d.source_id=x.source_id
      WHERE x.instrument_id=$1 AND lower(d.source_code)=lower($2) AND x.identifier_type=$3
        AND (x.valid_from IS NULL OR x.valid_from<=CURRENT_DATE)
        AND (x.valid_to IS NULL OR x.valid_to>=CURRENT_DATE)
      ORDER BY x.valid_from DESC NULLS LAST,x.identifier_id DESC LIMIT 1`,
    [instrument.instrument_id, source, type]
  );
  let value = existing.rows[0]?.identifier_value || null;
  if (!value) {
    value = deriveProviderIdentifier(instrument.canonical_code, source, type);
    if (value) {
      const sourceRows = await query('SELECT source_id FROM ops.data_sources WHERE lower(source_code)=lower($1) LIMIT 1', [source]);
      const sourceId = sourceRows.rows[0]?.source_id;
      if (!sourceId) return writeIdentifierCache(key, null);
      await query(
        `INSERT INTO core.instrument_identifiers(instrument_id,source_id,identifier_type,identifier_value,valid_from)
         VALUES($1,$2,$3,$4,CURRENT_DATE)
         ON CONFLICT(source_id,identifier_type,identifier_value,valid_from) DO NOTHING`,
        [instrument.instrument_id, sourceId, type, value]
      );
      const verify = await query(
        `SELECT i.instrument_id,i.canonical_code,x.identifier_value
           FROM core.instrument_identifiers x JOIN core.instruments i ON i.instrument_id=x.instrument_id
          WHERE x.source_id=$1 AND x.identifier_type=$2 AND x.identifier_value=$3
            AND (x.valid_to IS NULL OR x.valid_to>=CURRENT_DATE)
          LIMIT 2`, [sourceId, type, value]
      );
      if (verify.rows.length !== 1 || Number(verify.rows[0].instrument_id) !== Number(instrument.instrument_id)) return writeIdentifierCache(key, null);
    }
  }
  if (!value) return writeIdentifierCache(key, null);
  const result = { instrument_id: instrument.instrument_id, canonical_code: instrument.canonical_code, identifier_value: value, source_code: source, identifier_type: type };
  writeIdentifierCache(key, result);
  writeIdentifierCache(cacheKey(['provider', instrument.instrument_id, '', source, type, '']), result);
  return result;
}

async function resolveProviderCode(input = {}, executor) {
  const args = typeof input === 'string' ? { canonicalCode: input } : input;
  const result = await resolveProviderIdentifier(args, executor);
  return result ? result.identifier_value : null;
}

// 证券短名不变量：只含汉字/字母/数字/*/&/-，且不含引号、顿号、括号等正文残留。
// 公告解析残名（如「为"航亚转债」「常青转债二、可转换公司」）不得写入主档（2026-10-21 审查 P-7）。
const DIRTY_NAME_CHARS = /["'“”‘’「」《》、，。；;：:（）()【】\s]/;
function isCleanSecurityName(value) {
  const name = String(value || '').trim();
  return Boolean(name) && name.length <= 20 && !DIRTY_NAME_CHARS.test(name);
}

// 主档交易所按规范代码后缀归一：.HK 永远是港交所，传入冲突值（历史错误或上游字段）
// 不写入主档；其它市场无后缀时保留调用方给出的交易所。
const EXCHANGE_BY_CANONICAL_SUFFIX = { SH: 'SSE', SZ: 'SZSE', BJ: 'BSE', HK: 'HKEX' };
const EXCHANGE_CODE_ALIASES = { SEHK: 'HKEX', HK: 'HKEX', SSE: 'SSE', SHSE: 'SSE', SZSE: 'SZSE', BSE: 'BSE', BJ: 'BSE' };

function normalizeInstrumentExchangeCode(canonicalCode, market, exchangeCode) {
  const suffix = (String(canonicalCode || '').trim().toUpperCase().match(/\.(SH|SZ|BJ|HK)$/) || [])[1];
  if (suffix) return EXCHANGE_BY_CANONICAL_SUFFIX[suffix];
  if (String(market || '').trim().toUpperCase() === 'HK') return 'HKEX';
  const text = String(exchangeCode || '').trim();
  return EXCHANGE_CODE_ALIASES[text.toUpperCase()] || text;
}

// 统一主档写入口：所有新增证券先写 core.instruments，再写供应商映射及公司-证券关系。
// executor 可传事务 client.query，保证主档、公司和映射同一事务提交。
async function ensureInstrumentIdentity({ canonicalCode, name = '', assetClass = 'stock', market = 'CN', exchangeCode = '', currencyCode = 'CNY', listDate = null, status = 'listed', rawData = {}, companyName = null, relationType = 'issued_by', identifiers = [] } = {}, executor) {
  const canonical = canonicalizeSecurityCode(canonicalCode, assetClass);
  if (!canonical) throw new Error('证券主档缺少 canonicalCode');
  const safeName = isCleanSecurityName(name) ? String(name).trim() : '';
  const safeExchangeCode = normalizeInstrumentExchangeCode(canonical, market, exchangeCode);
  const query = executor || pool.query.bind(pool);
  const instrumentResult = await query(
    `INSERT INTO core.instruments(canonical_code,name,asset_class,market,exchange_code,currency_code,list_date,status,raw_data)
     VALUES($1,$2,$3,$4,$5,$6,$7::date,$8,$9::jsonb)
     ON CONFLICT(canonical_code) DO UPDATE SET
       name=CASE
              WHEN EXCLUDED.name='' THEN core.instruments.name
              WHEN core.instruments.name ~ '[一-龥]' AND EXCLUDED.name !~ '[一-龥]' THEN core.instruments.name
              ELSE EXCLUDED.name
            END,
       asset_class=EXCLUDED.asset_class,market=EXCLUDED.market,exchange_code=EXCLUDED.exchange_code,
       currency_code=EXCLUDED.currency_code,list_date=COALESCE(core.instruments.list_date,EXCLUDED.list_date),
       status=CASE
                WHEN core.instruments.status IN ('introduction','gem_transfer','de_spac','cancelled','canceled','postponed') THEN core.instruments.status
                WHEN core.instruments.status='listed' AND EXCLUDED.status<>'listed' THEN core.instruments.status
                ELSE EXCLUDED.status
              END,
       raw_data=core.instruments.raw_data || EXCLUDED.raw_data,updated_at=now()
     RETURNING instrument_id,canonical_code,name`,
    [canonical, safeName, assetClass, market, safeExchangeCode, currencyCode, listDate || null, status, JSON.stringify(rawData || {})]
  );
  const instrument = instrumentResult.rows[0];
  if (!instrument) throw new Error(`证券主档写入失败：${canonical}`);
  let companyId = null;
  const company = String(companyName == null ? (assetClass === 'stock' ? safeName : '') : companyName).trim();
  if (company) {
    // 公司名称会随 ST/XD 等简称变化；证券已经有关联公司时必须复用，避免名称变化制造第二套公司主档。
    const existingCompany = await query(
      `SELECT c.company_id
         FROM core.company_instruments ci
         JOIN core.companies c ON c.company_id=ci.company_id
        WHERE ci.instrument_id=$1 AND ci.relation_type=$2
        ORDER BY CASE WHEN c.raw_data->>'ts_code'=$3 THEN 0
                      WHEN c.raw_data->>'backfill'='migration122' THEN 2 ELSE 1 END,
                 ci.valid_from DESC NULLS LAST,c.company_id
        LIMIT 1`, [instrument.instrument_id, relationType, canonical]
    );
    companyId = existingCompany.rows[0]?.company_id || null;
    if (companyId) {
      await query(
        `UPDATE core.companies SET short_name=$2,raw_data=raw_data || $3::jsonb,updated_at=now()
          WHERE company_id=$1`,
        [companyId, safeName || company, JSON.stringify(rawData || {})]
      );
    } else {
      const companyResult = await query(
        `INSERT INTO core.companies(legal_name,short_name,country_code,raw_data)
         VALUES($1,$2,$3,$4::jsonb)
         ON CONFLICT(country_code,legal_name) DO UPDATE SET short_name=EXCLUDED.short_name,raw_data=core.companies.raw_data || EXCLUDED.raw_data,updated_at=now()
         RETURNING company_id`,
        [company, safeName || company, market === 'HK' ? 'HK' : 'CN', JSON.stringify(rawData || {})]
      );
      companyId = companyResult.rows[0]?.company_id || null;
      if (companyId) await query(
        `INSERT INTO core.company_instruments(company_id,instrument_id,relation_type,valid_from)
         VALUES($1,$2,$3,$4::date) ON CONFLICT(company_id,instrument_id,relation_type) DO UPDATE SET valid_from=COALESCE(core.company_instruments.valid_from,EXCLUDED.valid_from)`,
        [companyId, instrument.instrument_id, relationType, listDate || null]
      );
    }
  }
  const sourceRows = await query(`SELECT source_id,source_code FROM ops.data_sources WHERE source_code=ANY($1::text[])`, [['tushare', 'tencent', 'eastmoney', 'sina', 'xueqiu', 'hkex_announcements']]);
  const sourceMap = Object.fromEntries(sourceRows.rows.map(row => [row.source_code, row.source_id]));
  const wanted = identifiers.length ? identifiers : [
    ['tushare', 'ts_code', deriveProviderIdentifier(canonical, 'tushare', 'ts_code')],
    ['tencent', 'quote_symbol', deriveProviderIdentifier(canonical, 'tencent', 'quote_symbol')],
    ['eastmoney', 'f10_code', deriveProviderIdentifier(canonical, 'eastmoney', 'f10_code')],
    ['eastmoney', 'guba_code', deriveProviderIdentifier(canonical, 'eastmoney', 'guba_code')],
    ['sina', 'symbol', deriveProviderIdentifier(canonical, 'sina', 'symbol')],
    ['xueqiu', 'symbol', deriveProviderIdentifier(canonical, 'xueqiu', 'symbol')],
  ];
  for (const item of wanted) {
    const [sourceCode, identifierType, identifierValue] = item;
    const sourceId = sourceMap[String(sourceCode || '').toLowerCase()];
    if (!sourceId || !identifierValue) continue;
    await query(
      `INSERT INTO core.instrument_identifiers(instrument_id,source_id,identifier_type,identifier_value,valid_from)
       VALUES($1,$2,$3,$4,$5::date) ON CONFLICT(source_id,identifier_type,identifier_value,valid_from) DO NOTHING`,
      [instrument.instrument_id, sourceId, identifierType, identifierValue, listDate || '0001-01-01']
    );
  }
  return { instrumentId: instrument.instrument_id, canonicalCode: instrument.canonical_code, companyId };
}

function clearIdentifierCache() { identifierCache.clear(); }

module.exports = { resolveAmbiguousSecurity, searchSecuritiesByName, resolveSecurityByName, normalizeImportedItems, detectCodeNameConflicts, canonicalizeSecurityCode, resolveCanonicalCode, resolveInstrument, resolveProviderIdentifier, resolveProviderCode, ensureInstrumentIdentity, isCleanSecurityName, clearIdentifierCache };

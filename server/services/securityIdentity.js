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

function explicitIdentityHintsOf(rawCode, options = {}) {
  const codeText = String(rawCode == null ? '' : rawCode).trim().toUpperCase();
  const suffix = codeText.match(/\.(SH|SZ|BJ|HK)$/);
  const prefix = codeText.match(/^(SH|SZ|BJ|HK)(?=\d)/);
  const codeEx = ((suffix && suffix[1]) || (prefix && prefix[1]) || '').toLowerCase() || null;

  const hintExchanges = new Set();
  const hintFamilies = new Set();
  const hintCurrencies = new Set();
  const collectEx = (value) => {
    const t = String(value == null ? '' : value).trim().toUpperCase();
    if (!t) return;
    if (['SH', 'SSE', 'SHSE', '沪市', '上交所', '上海证券交易所', 'KCB', '科创板'].includes(t)) {
      hintExchanges.add('sh');
      hintFamilies.add('CN');
    } else if (['SZ', 'SZSE', '深市', '深交所', '深圳证券交易所'].includes(t)) {
      hintExchanges.add('sz');
      hintFamilies.add('CN');
    } else if (['BJ', 'BSE', '京市', '北交所', '北京证券交易所'].includes(t)) {
      hintExchanges.add('bj');
      hintFamilies.add('CN');
    } else if (['HK', 'HKEX', 'SEHK', '港股', '港交所', '香港交易所', '香港联合交易所'].includes(t)) {
      hintExchanges.add('hk');
      hintFamilies.add('HK');
    } else if (['CN', 'A股', 'A-SHARE', 'ASHARE', 'A', '内地', '内地股票', '沪深', '沪深京'].includes(t)) {
      hintFamilies.add('CN');
    } else if (['US', 'USA', 'NASDAQ', 'NYSE', 'AMEX', '美股', '美交所'].includes(t)) {
      hintExchanges.add('us');
      hintFamilies.add('US');
    }
  };
  const collectCur = (value) => {
    const t = String(value == null ? '' : value).trim().toUpperCase();
    if (!t) return;
    if (t === 'HKD') hintCurrencies.add('HK');
    else if (t === 'CNY' || t === 'RMB') hintCurrencies.add('CN');
    else if (t === 'USD') hintCurrencies.add('US');
  };
  collectEx(options.market);
  collectEx(options.market_hint);
  collectEx(options.marketHint);
  collectEx(options.subtype);
  collectCur(options.currency);
  collectCur(options.quote_currency);
  collectCur(options.quoteCurrency);

  // F-10：交易所级冲突（如 000921.SZ 配 沪市）、市场族冲突（如 00819.HK 配 CN/A股、CN vs HK）与币种级冲突均判 CONFLICT。
  if (hintExchanges.size > 1 || hintCurrencies.size > 1 || hintFamilies.size > 1) {
    return { market: 'CONFLICT', exchange: null, conflict: true };
  }
  const hintEx = hintExchanges.size === 1 ? [...hintExchanges][0] : null;
  if (codeEx && hintEx && codeEx !== hintEx) {
    return { market: 'CONFLICT', exchange: null, conflict: true };
  }
  const codeFamily = codeEx ? (codeEx === 'hk' ? 'HK' : 'CN') : null;
  const hintFamily = hintFamilies.size === 1 ? [...hintFamilies][0] : null;
  if (codeFamily && hintFamily && codeFamily !== hintFamily) {
    return { market: 'CONFLICT', exchange: null, conflict: true };
  }

  const resolvedEx = codeEx || hintEx;
  const resolvedMarket = resolvedEx
    ? (resolvedEx === 'hk' ? 'HK' : (resolvedEx === 'us' ? 'US' : 'CN'))
    : hintFamily;
  const hintCur = hintCurrencies.size === 1 ? [...hintCurrencies][0] : null;
  if (resolvedMarket && hintCur && resolvedMarket !== hintCur) {
    return { market: 'CONFLICT', exchange: null, conflict: true };
  }
  return { market: resolvedMarket || hintCur || null, exchange: resolvedEx || null, conflict: false };
}

function explicitMarketOfHints(rawCode, options = {}) {
  const hints = explicitIdentityHintsOf(rawCode, options);
  return hints.conflict ? 'CONFLICT' : hints.market;
}

function chooseHongKongRow(rawCode, rawName, rows, options = {}) {
  const code = cleanCode(rawCode);
  if (!/^\d{6}$/.test(code) || code[0] !== '0') return null;

  // F-10：尊重显式交易所后缀、市场与币种；明确为 CN（如 .SZ/.SH/.BJ、深市/沪市、CNY）或互相冲突时禁止自动转港股。
  const explicitMarket = explicitMarketOfHints(rawCode, options);
  if (explicitMarket === 'CN' || explicitMarket === 'CONFLICT') return null;

  const hkCode = code.slice(1);
  const rawKey = normalizeNameText(rawName);
  const candidates = uniqueRows(rows);
  const hkByCode = candidates.filter(row => isHongKong(row) && plainCode(row.canonical_code) === hkCode);
  // F-03/F-07：六位补零港股识别复用统一名称归一（NFKC/形近字/繁简）且拒绝剥离后为空的无效名称（如 ST/退/港股）。
  const hkByName = rawKey
    ? candidates.filter(row => isHongKong(row) && namesCompatible(row.name, rawName))
    : [];
  const rawCodeRows = candidates.filter(row => !isHongKong(row) && plainCode(row.canonical_code) === code);
  const rawNameMatches = rawKey
    ? rawCodeRows.filter(row => namesCompatible(row.name, rawName))
    : [];

  // F-12：名称同时命中港股与 A 股且并非精确同名双上市公司（如「天能动力岳阳兴长」混写）时禁止自动猜测。
  if (hkByName.length > 0 && rawNameMatches.length > 0) {
    const hkSameNameAsCn = hkByName.some(hkRow =>
      rawNameMatches.some(cnRow => normalizeInstrumentName(hkRow.name) === normalizeInstrumentName(cnRow.name)));
    if (!hkSameNameAsCn) return null;
  }

  // F-10：A/H 同名双上市（如 002050.SZ/02050.HK 三花智控、000921.SZ/00921.HK 海信家电、002865.SZ/02865.HK 钧达股份），
  // 在未明确指定港股/HKD 时禁止仅凭名称匹配把六位 A 股代码改为港股。
  if (rawNameMatches.length > 0 && explicitMarket !== 'HK') return null;

  // 名称和去掉一位补零后的港股代码同时命中时，优先级最高。
  const namedCodeMatch = hkByName.filter(row => plainCode(row.canonical_code) === hkCode);
  if (namedCodeMatch.length === 1) return namedCodeMatch[0];
  // 原始名称确实为空时才允许仅凭唯一港股代码修正；非空名称（含无效名称 ST/退/港股）绝不走无名兜底。
  if (hkByCode.length === 1 && rawCodeRows.length === 0 && !rawKey) return hkByCode[0];
  return null;
}

// executor 仅用于测试或账本事务复用；默认读取统一证券主档。
async function resolveAmbiguousSecurity(rawCode, rawName, executor, options = {}) {
  const code = cleanCode(rawCode);
  if (!/^\d{6}$/.test(code) || code[0] !== '0') return null;

  // F-10：明确 A 股后缀/市场/币种或冲突时，直接短路保留原身份，无需查询主档改写为港股。
  const explicitMarket = explicitMarketOfHints(rawCode, options);
  if (explicitMarket === 'CN' || explicitMarket === 'CONFLICT') return null;

  const query = executor || pool.query.bind(pool);
  try {
    const hkCode = code.slice(1);
    const nameCandidates = [...new Set([nameKey(rawName), normalizeNameText(rawName)].filter(Boolean))];
    const result = await query(
      `SELECT canonical_code, name, market, exchange_code, currency_code
         FROM core.instruments
        WHERE regexp_replace(canonical_code, '\\D', '', 'g') = ANY($1::text[])
           OR regexp_replace(name, '[[:space:]]+', '', 'g') = ANY($2::text[])`,
      [[code, hkCode], nameCandidates]
    );
    const row = chooseHongKongRow(rawCode, rawName, result.rows, options);
    return row ? identityFromRow(row) : null;
  } catch (_) {
    // 主档不可用时保持旧规则，不阻断导入或交易入账。
    return null;
  }
}

// 明确形近的片假名/康熙部首（如 OCR 将「天能动力」误识为「天能动カ」U+30AB）归一映射。
// 仅在身份比对键中使用，不改写原始展示名，也不放宽跨公司名称校验。
const OCR_CONFUSABLE_MAP = {
  '\u30AB': '力', // カ -> 力
  '\u30ED': '口', // ロ -> 口
  '\u30A8': '工', // エ -> 工
  '\u30CB': '二', // ニ -> 二
  '\u30C8': '卜', // ト -> ト -> 卜
  '\u30FC': '一', // ー -> 一
  '\u2F12': '力', // ⼒ -> 力
  '\u2F1D': '口', // ⼝ -> 口
  '\u2F2F': '工', // ⼯ -> 工
  '\u2F06': '二', // ⼆ -> 二
  '\u2F00': '一', // ⼀ -> 一
  '\u2F18': '卜', // ⼘ -> 卜
};
const OCR_CONFUSABLE_RE = /[\u30AB\u30ED\u30A8\u30CB\u30C8\u30FC\u2F12\u2F1D\u2F2F\u2F06\u2F00\u2F18]/g;

// 证券名称常见繁体→简体单字映射（严格一对一繁简对应，不含近似异字，避免错把不同公司判成相同）。
const SECURITY_NAME_TRAD_TO_SIMP = {
  '動': '动', '陽': '阳', '興': '兴', '長': '长', '電': '电', '氣': '气', '華': '华', '國': '国',
  '銀': '银', '業': '业', '發': '发', '產': '产', '東': '东', '車': '车', '網': '网', '創': '创',
  '藍': '蓝', '鋼': '钢', '鐵': '铁', '礦': '矿', '藥': '药', '醫': '医', '學': '学', '區': '区',
  '際': '际', '團': '团', '貿': '贸', '經': '经', '濟': '济', '運': '运', '輸': '输', '傳': '传',
  '體': '体', '樂': '乐', '廣': '广', '慶': '庆', '開': '开', '關': '关', '飛': '飞', '馬': '马',
  '鳥': '鸟', '龍': '龙', '鳳': '凤', '風': '风', '雲': '云', '萬': '万', '與': '与', '專': '专',
  '為': '为', '對': '对', '將': '将', '應': '应', '總': '总', '數': '数', '據': '据', '資': '资',
  '買': '买', '賣': '卖', '機': '机', '構': '构', '營': '营', '達': '达', '進': '进', '過': '过',
  '這': '这', '個': '个', '門': '门', '問': '问', '間': '间', '時': '时', '點': '点', '線': '线',
  '組': '组', '織': '织', '統': '统', '繼': '继', '續': '续', '優': '优', '勝': '胜', '麗': '丽',
  '寶': '宝', '豐': '丰', '輝': '辉', '環': '环', '騰': '腾', '訊': '讯', '嵐': '岚', '圖': '图',
  '險': '险', '亞': '亚', '歐': '欧', '陸': '陆', '島': '岛', '灣': '湾', '粵': '粤', '漢': '汉',
  '蘇': '苏', '寧': '宁', '魯': '鲁', '遼': '辽', '陝': '陕', '貴': '贵', '順': '顺', '藝': '艺',
  '衛': '卫', '護': '护', '邊': '边', '遠': '远', '連': '连', '選': '选', '鄭': '郑', '鄧': '邓',
  '劉': '刘', '陳': '陈', '張': '张', '趙': '赵', '黃': '黄', '吳': '吴', '孫': '孙', '楊': '杨',
  '盧': '卢', '莊': '庄', '農': '农', '養': '养', '餘': '余', '魚': '鱼', '鮮': '鲜', '鳴': '鸣',
  '齊': '齐', '齒': '齿', '蘋': '苹', '薩': '萨', '葉': '叶', '維': '维', '綜': '综', '綠': '绿',
  '縣': '县', '績': '绩', '纖': '纤', '潔': '洁', '澤': '泽', '濤': '涛', '溫': '温', '滿': '满',
  '燈': '灯', '燒': '烧', '熱': '热', '愛': '爱', '獨': '独', '獎': '奖', '獻': '献', '腦': '脑',
  '膠': '胶', '臨': '临', '臺': '台', '舉': '举', '舊': '旧', '艦': '舰', '艙': '舱', '艱': '艰',
  '處': '处', '虛': '虚', '蟲': '虫', '號': '号', '術': '术', '裝': '装', '裡': '里', '補': '补',
  '製': '制', '複': '复', '見': '见', '規': '规', '視': '视', '親': '亲', '覺': '觉', '覽': '览',
  '觀': '观', '觸': '触', '計': '计', '討': '讨', '訓': '训', '記': '记', '許': '许', '設': '设',
  '訪': '访', '證': '证', '評': '评', '識': '识', '訴': '诉', '詞': '词', '詢': '询', '試': '试',
  '詩': '诗', '話': '话', '詳': '详', '語': '语', '誠': '诚', '誤': '误', '說': '说', '讀': '读',
  '課': '课', '調': '调', '談': '谈', '請': '请', '論': '论', '謝': '谢', '譜': '谱', '警': '警',
  '譯': '译', '議': '议', '變': '变', '讓': '让', '負': '负', '財': '财', '責': '责', '賢': '贤',
  '貧': '贫', '貨': '货', '質': '质', '購': '购', '貯': '贮', '貫': '贯', '貶': '贬', '貸': '贷',
  '費': '费', '貼': '贴', '賀': '贺', '賦': '赋', '賞': '赏', '賜': '赐', '賠': '赔', '賴': '赖',
  '賺': '赚', '賽': '赛', '贈': '赠', '贏': '赢', '趨': '趋', '躍': '跃', '軍': '军', '軒': '轩',
  '軟': '软', '轟': '轰', '軸': '轴', '輕': '轻', '載': '载', '較': '较', '輔': '辅', '輛': '辆',
  '輩': '辈', '輪': '轮', '輯': '辑', '辭': '辞', '辦': '办', '遷': '迁', '遺': '遗', '邁': '迈',
  '還': '还', '針': '针', '釣': '钓', '銅': '铜', '銘': '铭', '銷': '销', '鋁': '铝', '銳': '锐',
  '鋰': '锂', '錄': '录', '錯': '错', '錦': '锦', '錠': '锭', '鍵': '键', '鍾': '钟', '鍋': '锅',
  '鍛': '锻', '鎮': '镇', '鏡': '镜', '鏈': '链', '鑄': '铸', '鑒': '鉴', '鑑': '鉴', '鑽': '钻',
  '閃': '闪', '閉': '闭', '閒': '闲', '閱': '阅', '闊': '阔', '隊': '队', '陰': '阴', '隨': '随',
  '隱': '隐', '隻': '只', '雙': '双', '雜': '杂', '雞': '鸡', '離': '离', '難': '难', '霧': '雾',
  '靜': '静', '韓': '韩', '韻': '韵', '頁': '页', '頂': '顶', '項': '项', '須': '须', '預': '预',
  '領': '领', '題': '题', '額': '额', '顏': '颜', '飲': '饮', '館': '馆', '馳': '驰', '驗': '验',
  '驛': '驿', '髮': '发', '鬱': '郁', '鬧': '闹', '鴻': '鸿', '鵬': '鹏', '鶴': '鹤', '鷗': '鸥',
  '鷹': '鹰', '麥': '麦', '麵': '面', '黨': '党', '齋': '斋', '齡': '龄', '龜': '龟', '聯': '联',
  '實': '实', '務': '务', '權': '权', '匯': '汇', '滙': '汇', '恆': '恒', '衆': '众', '眾': '众',
  '淨': '净', '價': '价', '結': '结', '註': '注', '無': '无', '強': '强', '現': '现', '報': '报',
  '轉': '转', '換': '换', '併': '并', '內': '内', '異': '异', '暫': '暂', '書': '书', '協': '协',
  '會': '会', '員': '员', '於': '于', '該': '该', '決': '决',
};
const TRAD_TO_SIMP_RE = new RegExp(`[${Object.keys(SECURITY_NAME_TRAD_TO_SIMP).join('')}]`, 'g');

function normalizeNameText(value) {
  return String(value == null ? '' : value)
    .normalize('NFKC')
    .trim()
    .replace(/\s+/g, '')
    .replace(OCR_CONFUSABLE_RE, ch => OCR_CONFUSABLE_MAP[ch] || ch)
    .replace(TRAD_TO_SIMP_RE, ch => SECURITY_NAME_TRAD_TO_SIMP[ch] || ch)
    .toUpperCase();
}

function normalizeInstrumentName(value) {
  return normalizeNameText(value)
    .replace(/^(\*?ST|XD|XR|DR|N|C)+/, '')
    .replace(/[-－—]?(A股|B股|H股|港股|退)$/i, '');
}

function isSeedPlaceholderName(value) {
  return /^测试(正股|转债|基金|股票|标的)/.test(String(value == null ? '' : value).trim());
}

function hasRawName(value) {
  return normalizeNameText(value).length > 0;
}

function isInvalidNormalizedName(value) {
  return hasRawName(value) && normalizeInstrumentName(value).length === 0;
}

function namesCompatible(a, b) {
  const rawA = normalizeNameText(a);
  const rawB = normalizeNameText(b);
  // 只有原始名称确实为空时才表示“未提供名称证据”。
  if (!rawA || !rawB) return true;
  const na = normalizeInstrumentName(a);
  const nb = normalizeInstrumentName(b);
  // F-07：原始名称非空但剥离前后缀后为空（如仅「ST」「退」「港股」「N」「C」），
  // 属无效名称证据，严禁兼容任意证券。
  if (!na || !nb) return false;
  if (na === nb) return true;
  const shorter = na.length <= nb.length ? na : nb;
  const longer = na.length <= nb.length ? nb : na;
  // 禁止单字子串误匹配。
  if (shorter.length < 2) return false;
  return longer.includes(shorter);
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

// F-11：判定是否属于“纯英文/拉丁主档名 vs 含汉字持仓名”（如 07489.HK「VOYAH Automotive ...」vs「岚图汽车」）。
function isCrossScriptNamePair(a, b) {
  const s1 = String(a == null ? '' : a).trim();
  const s2 = String(b == null ? '' : b).trim();
  if (!s1 || !s2) return false;
  const hasCjk = s => /[\u3400-\u9fff]/.test(s);
  return hasCjk(s1) !== hasCjk(s2);
}

// F-11/F-08：仅从同代码同市场的行情缓存或已确认终盘日价收集跨语种可信别名证据；
// 过滤未确认/候选/过期名称，且若收集到的非空名称彼此冲突则返回空数组（禁止相互背书）。
function filterTrustedCorroboratedNames(rawNames) {
  const cleaned = [...new Set((rawNames || []).map(v => String(v == null ? '' : v).trim()).filter(Boolean))];
  if (!cleaned.length) return [];
  const valid = cleaned.filter(name => !isInvalidNormalizedName(name));
  if (!valid.length) return [];
  for (let i = 0; i < valid.length; i++) {
    for (let j = i + 1; j < valid.length; j++) {
      if (!isCrossScriptNamePair(valid[i], valid[j]) && !namesCompatible(valid[i], valid[j])) {
        return [];
      }
    }
  }
  return valid;
}

async function loadTrustedCrossScriptAliases(masterRow, query) {
  if (!masterRow || !query) return [];
  const canonical = String(masterRow.canonical_code || '').trim().toUpperCase();
  const match = canonical.match(/^(\d{5,6})\.(SH|SZ|BJ|HK)$/);
  if (!match) return [];
  const bare = match[1];
  const ex = match[2];
  const isHk = ex === 'HK';
  const codeCandidates = isHk && bare.length === 5 ? [bare, bare.padStart(6, '0')] : [bare];
  const cacheMarkets = [ex.toLowerCase(), isHk ? 'HK' : 'CN'];
  const dailyMarket = isHk ? 'HK' : 'CN';
  const collected = [];
  try {
    const cacheRes = await query(
      `SELECT DISTINCT name FROM market_quote_cache
        WHERE code = ANY($1::text[]) AND lower(market) = ANY($2::text[])
          AND name IS NOT NULL AND TRIM(name) <> ''`,
      [codeCandidates, cacheMarkets.map(m => m.toLowerCase())]
    );
    (cacheRes && cacheRes.rows || []).forEach(r => { if (r && r.name) collected.push(r.name); });
  } catch (_) {}
  try {
    const dailyRes = await query(
      `SELECT DISTINCT name FROM daily_prices
        WHERE code = ANY($1::text[]) AND upper(market) = $2
          AND quality = 'confirmed' AND is_final = true
          AND name IS NOT NULL AND TRIM(name) <> ''`,
      [codeCandidates, dailyMarket]
    );
    (dailyRes && dailyRes.rows || []).forEach(r => { if (r && r.name) collected.push(r.name); });
  } catch (_) {}
  return filterTrustedCorroboratedNames(collected);
}

async function detectCodeNameConflicts(items, query, options = {}) {
  const codeSet = new Set();
  const nameSet = new Set();
  const addCodeWithPadding = (val) => {
    const d = plainCode(val);
    if (!d) return;
    codeSet.add(d);
    // F-12：与 effectivePrice 保持同一双向五/六位补零扩展规则，确保单条输入也能取回跨市场候选。
    if (d.length === 5) codeSet.add(d.padStart(6, '0'));
    if (d.length === 6 && d.startsWith('0')) codeSet.add(d.slice(-5));
  };
  for (const item of items) {
    if (!item || !item.code) continue;
    const checkCode = item._rawCodeForConflict || item.raw_code || item.code;
    addCodeWithPadding(checkCode);
    addCodeWithPadding(canonicalOfImportCode(checkCode, item.name));
    if (item.name) {
      const nm = nameKey(item.name);
      const normNm = normalizeNameText(item.name);
      if (nm) nameSet.add(nm);
      if (normNm) nameSet.add(normNm);
    }
  }
  if (!codeSet.size) return items;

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

  const aliasCache = new Map();
  const getAliases = async (masterRow) => {
    const key = String(masterRow.canonical_code || '').toUpperCase();
    if (!aliasCache.has(key)) aliasCache.set(key, await loadTrustedCrossScriptAliases(masterRow, query));
    return aliasCache.get(key);
  };

  const results = [];
  for (const item of items) {
    if (!item || !item.code) { results.push(item); continue; }
    const checkCode = item._rawCodeForConflict || item.raw_code || item.code;
    const digits = plainCode(checkCode);
    if (!digits) { results.push(item); continue; }
    const rawItemName = String(item.name == null ? '' : item.name).trim();
    const effItemName = rawItemName && rawItemName.toUpperCase() !== String(checkCode).trim().toUpperCase()
      && rawItemName.toUpperCase() !== String(item.code).trim().toUpperCase()
      ? rawItemName
      : '';
    // F-10：显式后缀/市场/币种冲突直接在冲突检测阶段拦截（即使名称为空或等于代码）。
    const hints = explicitIdentityHintsOf(checkCode, item);
    const explicitMarket = hints.conflict ? 'CONFLICT' : hints.market;
    if (explicitMarket === 'CONFLICT') {
      results.push({
        ...item,
        _identityConflict: {
          code: item.code,
          codeName: '市场与币种/代码后缀冲突',
          itemName: rawItemName || String(item.code),
          nameCandidates: [],
        },
      });
      continue;
    }
    const checkCodeText = String(checkCode == null ? '' : checkCode).trim().toUpperCase();
    const hasExplicitExchange = /\.(SH|SZ|BJ|HK)$/.test(checkCodeText) || /^(SH|SZ|BJ|HK)\d{5,6}$/.test(checkCodeText);
    const targetCanonical = canonicalOfImportCode(checkCode, item.name);
    const targetDigits = plainCode(targetCanonical);
    let codeRows = rows.filter(row => {
      const rowCanon = String(row.canonical_code || '').trim().toUpperCase();
      if (hasExplicitExchange) return rowCanon === targetCanonical;
      const rowDigits = plainCode(rowCanon);
      return rowDigits === digits || (Boolean(targetDigits) && rowDigits === targetDigits);
    });
    const rowExchangeOf = (row) => {
      const canon = String(row && row.canonical_code || '').trim().toUpperCase();
      const m = canon.match(/\.(SH|SZ|BJ|HK)$/);
      if (m) return m[1].toLowerCase();
      const ex = String(row && row.exchange_code || '').trim().toUpperCase();
      if (ex === 'SSE' || ex === 'SHSE' || ex === 'SH') return 'sh';
      if (ex === 'SZSE' || ex === 'SZ') return 'sz';
      if (ex === 'BSE' || ex === 'BJ') return 'bj';
      if (ex === 'HKEX' || ex === 'SEHK' || ex === 'HK') return 'hk';
      return null;
    };
    // F-10：裸代码（如 600000/000819/00819/000921/000001）携带市场族（CN/A股/HK/港股/HKD/US/美股/USD）或交易所提示时，
    // 主档命中记录必须与该市场族和交易所一致。
    if (explicitMarket === 'HK' || explicitMarket === 'CN' || explicitMarket === 'US') {
      const rowMarketOf = (row) => (isHongKong(row) ? 'HK' : 'CN');
      const familyMismatch = codeRows.length > 0 && codeRows.every(row => rowMarketOf(row) !== explicitMarket);
      if (familyMismatch) {
        const expectedRows = rows.filter(row => rowMarketOf(row) === explicitMarket
          && (plainCode(row.canonical_code) === digits
            || (digits.length === 5 && plainCode(row.canonical_code) === digits.padStart(6, '0'))
            || (digits.length === 6 && digits.startsWith('0') && plainCode(row.canonical_code) === digits.slice(-5))));
        results.push({
          ...item,
          _identityConflict: {
            code: item.code,
            codeName: expectedRows.length
              ? `${expectedRows[0].canonical_code}（${expectedRows[0].name}）`
              : `${codeRows[0].canonical_code}（${codeRows[0].name}，市场为 ${rowMarketOf(codeRows[0])}）`,
            itemName: String(item.name).trim(),
            nameCandidates: codeRows.filter(row => namesCompatible(row.name, item.name)).map(row => row.canonical_code),
          },
        });
        continue;
      }
      if (codeRows.some(row => rowMarketOf(row) === explicitMarket)) {
        codeRows = codeRows.filter(row => rowMarketOf(row) === explicitMarket);
      }
    }
    if (hints.exchange && codeRows.length > 0) {
      const allExMismatch = codeRows.every(row => {
        const ex = rowExchangeOf(row);
        return Boolean(ex && ex !== hints.exchange);
      });
      if (allExMismatch) {
        const exLabelMap = { sh: '沪市', sz: '深市', bj: '京市', hk: '港股' };
        results.push({
          ...item,
          _identityConflict: {
            code: item.code,
            codeName: `${codeRows[0].canonical_code}（${codeRows[0].name}，交易所为 ${exLabelMap[rowExchangeOf(codeRows[0])] || rowExchangeOf(codeRows[0])}）`,
            itemName: String(item.name).trim(),
            nameCandidates: codeRows.filter(row => namesCompatible(row.name, item.name)).map(row => row.canonical_code),
          },
        });
        continue;
      }
      if (codeRows.some(row => rowExchangeOf(row) === hints.exchange)) {
        codeRows = codeRows.filter(row => rowExchangeOf(row) === hints.exchange);
      }
    }
    // F-10-D：显式交易所后缀不存在但同数字代码存在其他交易所主档时（如 000921.SH/000819.SH/600000.SZ），
    // 即使名称为空也必须阻断，严禁绕过作为无主档证券入账。
    if (!codeRows.length && hasExplicitExchange) {
      const plainRows = rows.filter(row => plainCode(row.canonical_code) === digits && row.name);
      if (plainRows.length > 0) {
        results.push({
          ...item,
          _identityConflict: {
            code: item.code,
            codeName: `${plainRows[0].canonical_code}（${plainRows[0].name}）`,
            itemName: effItemName || String(item.code),
            nameCandidates: effItemName
              ? rows.filter(row => row.name && namesCompatible(row.name, effItemName)).map(row => row.canonical_code)
              : [],
          },
        });
        continue;
      }
    }
    // F-10-D：无有效名称时已完成市场族/交易所及错误后缀拦截；不再执行名称包含比对。
    if (!effItemName) {
      results.push(item);
      continue;
    }
    const nameCandidates = rows
      .filter(row => row.name && namesCompatible(row.name, effItemName))
      .map(row => row.canonical_code);
    if (!codeRows.length) {
      const plainRows = hasExplicitExchange
        ? rows.filter(row => plainCode(row.canonical_code) === digits && row.name)
        : [];
      if (plainRows.length > 0) {
        results.push({
          ...item,
          _identityConflict: {
            code: item.code,
            codeName: `${plainRows[0].canonical_code}（${plainRows[0].name}）`,
            itemName: effItemName,
            nameCandidates,
          },
        });
        continue;
      }
      // F-10-D：无主档的 5/6 位代码（如 99887）若名称明确命中另一只已有主档证券（如 000819.SZ 岳阳兴长），同样拦截。
      const isSecurityDigitCode = /^\d{5,6}$/.test(digits);
      if ((hasExplicitExchange || isSecurityDigitCode) && nameCandidates.length > 0) {
        results.push({
          ...item,
          _identityConflict: {
            code: item.code,
            codeName: hasExplicitExchange ? '主档无此交易所代码' : '主档无此代码',
            itemName: effItemName,
            nameCandidates,
          },
        });
        continue;
      }
      results.push(item);
      continue;
    }
    let matchedTarget = codeRows.some(row => namesCompatible(row.name, item.name));
    // F-11：英文主档 vs 汉字持仓名（如 07489.HK 岚图汽车 vs VOYAH ...）复用统一可信别名佐证。
    if (!matchedTarget && !isInvalidNormalizedName(item.name)) {
      for (const row of codeRows) {
        if (!isCrossScriptNamePair(item.name, row.name)) continue;
        const aliases = await getAliases(row);
        if (aliases.some(alias => namesCompatible(item.name, alias))) {
          matchedTarget = true;
          break;
        }
      }
    }
    if (matchedTarget) {
      // F-12：混合多个不同证券名称（如「天能动力岳阳兴长」或「天能動力/岳陽興長」）且并非精确命中当前代码时，仍标冲突。
      const normItem = normalizeInstrumentName(item.name);
      const exactMatch = codeRows.some(row => normalizeInstrumentName(row.name) === normItem);
      const otherNamedMatch = !exactMatch && rows.some(row =>
        row.name
        && !codeRows.includes(row)
        && normalizeInstrumentName(row.name) !== normalizeInstrumentName(codeRows[0].name)
        && namesCompatible(row.name, item.name)
      );
      if (!otherNamedMatch) { results.push(item); continue; }
    }
    results.push({
      ...item,
      _identityConflict: {
        code: item.code,
        codeName: codeRows[0].name,
        itemName: String(item.name).trim(),
        nameCandidates,
      },
    });
  }
  return results;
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
  const exactKey = normalizeNameText(q);
  const likePattern = `%${q}%`;
  const normLikePattern = `%${exactKey}%`;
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
  if (normLikePattern !== likePattern) {
    try {
      const normRes = await query(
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
        [exactKey, normLikePattern, `${exactKey}%`, limit * 2]
      );
      (normRes.rows || []).forEach(r => pushCandidate(buildNameCandidate(r)));
    } catch (_) {}
  }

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
    const aExact = normalizeNameText(a.name) === exactKey ? 0 : (normalizeNameText(a.name).startsWith(exactKey) ? 1 : 2);
    const bExact = normalizeNameText(b.name) === exactKey ? 0 : (normalizeNameText(b.name).startsWith(exactKey) ? 1 : 2);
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
  const exactKey = normalizeNameText(cleanedName);
  const all = await searchSecuritiesByName(cleanedName, { limit: 10 }, executor);
  const exact = all.filter(c => normalizeNameText(c.name) === exactKey);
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
    const hints = {
      market: item.market,
      market_hint: item.market_hint,
      subtype: item.subtype,
      currency: item.quote_currency || item.currency,
    };
    const key = [
      cleanCode(rawCode),
      rawCode.toUpperCase(),
      nameKey(rawName),
      String(hints.market || hints.market_hint || '').toUpperCase(),
      String(hints.subtype || ''),
      String(hints.currency || '').toUpperCase(),
    ].join('\u0000');
    if (!resolved.has(key)) resolved.set(key, await resolveAmbiguousSecurity(rawCode, rawName, query, hints));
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
    const key = [
      cleanCode(rawCode),
      rawCode.toUpperCase(),
      nameKey(rawName),
      String(item.market || item.market_hint || '').toUpperCase(),
      String(item.subtype || ''),
      String(item.quote_currency || item.currency || '').toUpperCase(),
    ].join('\u0000');
    const identity = resolved.get(key);
    if (!identity) return { ...item, _rawCodeForConflict: rawCode, code: classifyCode.normalizeCode(rawCode, rawName) };
    // F-10-D：保留用户原始显式传入的币种/市场提示，防止将「000819 天能动力 + USD」静默改写为 HKD 后绕过冲突检测。
    const rawCur = String(item.quote_currency || item.quoteCurrency || item.currency || '').trim().toUpperCase();
    const rawMarketVal = String(item.market || '').trim();
    const preserveCur = rawCur && identity.quote_currency && rawCur !== String(identity.quote_currency).toUpperCase();
    const preserveMarket = rawMarketVal && (() => {
      const h = explicitIdentityHintsOf(rawCode, { market: rawMarketVal, currency: rawCur || identity.quote_currency });
      return h.conflict || (h.market && identity.market && (
        (identity.market === '港股' && h.market !== 'HK')
        || (['沪市', '深市', '京市'].includes(identity.market) && h.market !== 'CN')
        || (identity.market === '美股' && h.market !== 'US')
      ));
    })();
    return {
      ...item,
      _rawCodeForConflict: preserveCur || preserveMarket ? rawCode : identity.code,
      code: preserveCur || preserveMarket ? classifyCode.normalizeCode(rawCode, rawName) : identity.code,
      name: rawName || identity.name,
      type: preserveCur || preserveMarket ? item.type : identity.type,
      subtype: preserveCur || preserveMarket ? item.subtype : identity.subtype,
      market: preserveMarket ? rawMarketVal : identity.market,
      quote_currency: preserveCur ? rawCur : identity.quote_currency,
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

module.exports = { resolveAmbiguousSecurity, searchSecuritiesByName, resolveSecurityByName, normalizeImportedItems, detectCodeNameConflicts, canonicalizeSecurityCode, resolveCanonicalCode, resolveInstrument, resolveProviderIdentifier, resolveProviderCode, ensureInstrumentIdentity, isCleanSecurityName, clearIdentifierCache, normalizeNameText, normalizeInstrumentName, isInvalidNormalizedName, isCrossScriptNamePair, filterTrustedCorroboratedNames, loadTrustedCrossScriptAliases, explicitIdentityHintsOf, explicitMarketOfHints, namesCompatible };

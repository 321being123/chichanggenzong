const PARSER_VERSION = '2.0.11';

// #305：统一繁体→简体关键字归一化，供分类、终态识别与港股子类型判定共用，消除繁简漏匹配。
const HK_TRAD_TO_SIMP_PAIRS = [
  ['要約', '要约'],
  ['收購', '收购'],
  ['註銷', '注销'],
  ['撤銷', '撤销'],
  ['撤回', '撤回'],
  ['計劃', '计划'],
  ['安排', '安排'],
  ['聯合', '联合'],
  ['強制性', '强制性'],
  ['無條件', '无条件'],
  ['附帶', '附带'],
  ['先決條件', '先决条件'],
  ['自願', '自愿'],
  ['現金', '现金'],
  ['結果', '结果'],
  ['結算', '结算'],
  ['過戶', '过户'],
  ['終止', '终止'],
  ['實施', '实施'],
  ['建議', '建议'],
  ['預計', '预计'],
  ['預期', '预期'],
  ['擬於', '拟于'],
  ['進度', '进度'],
  ['已經', '已经'],
  ['獲得', '获得'],
  ['達成', '达成'],
  ['通過', '通过'],
  ['進行', '进行'],
  ['委員會', '委员会'],
  ['覆核', '覆核'],
  ['換股', '换股'],
  ['合併', '合并'],
  ['申報', '申报'],
  ['選擇權', '选择权'],
  ['異議', '异议'],
  ['股東', '股东'],
  ['請求權', '请求权'],
  ['境內', '境内'],
  ['轉換', '转换'],
  ['轉股', '转股'],
  ['暫停', '暂停'],
  ['恢復', '恢复'],
  ['買賣', '买卖'],
  ['免於', '免于'],
  ['發出', '发出'],
  ['對外', '对外'],
  ['投資', '投资'],
  ['報告書', '报告书'],
  ['公眾持股量', '公众持股量'],
  ['獲', '获'],
  ['過', '过'],
  ['達', '达'],
  ['實', '实'],
  ['註', '注'],
  ['銷', '销'],
  ['進', '进'],
  ['終', '终'],
  ['結', '结'],
  ['價', '价'],
  ['購', '购'],
  ['權', '权'],
  ['劃', '划'],
  ['預', '预'],
  ['計', '计'],
  ['擬', '拟'],
  ['籌', '筹'],
  ['聯', '联'],
  ['無', '无'],
  ['強', '强'],
  ['願', '愿'],
  ['現', '现'],
  ['報', '报'],
  ['證', '证'],
  ['轉', '转'],
  ['換', '换'],
  ['併', '并'],
  ['內', '内'],
  ['異', '异'],
  ['暫', '暂'],
  ['買', '买'],
  ['賣', '卖'],
  ['發', '发'],
  ['書', '书'],
  ['眾', '众'],
  ['協', '协'],
  ['議', '议'],
  ['會', '会'],
  ['員', '员'],
  ['關', '关'],
  ['於', '于'],
  ['該', '该'],
  ['為', '为'],
  ['決', '决'],
];

function normalizeArbitrageTitle(title) {
  let text = String(title || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  for (const [trad, simp] of HK_TRAD_TO_SIMP_PAIRS) {
    if (text.includes(trad)) text = text.split(trad).join(simp);
  }
  return text;
}

// #305：港股纯除牌/取消上市地位决定公告（非私有化、非要约、非供股）不得混入套利机会。
function isHkDelistingOnlyTitle(title) {
  const text = normalizeArbitrageTitle(title);
  if (!text) return false;
  const isDelisting = /取消上市地位|取消上市|除牌|上市覆核委员会|上市委员会有关取消/.test(text);
  if (!isDelisting) return false;
  return !/私有化|privatisation|privatization|要约|offer|注销价|供股|rights issue|rights subscription/i.test(text);
}

const HK_SUBTYPE_LABELS = Object.freeze({
  privatisation: '私有化',
  offer: '要约',
  rights: '供股权',
});

// #305：在合并后的「港股套利」页签内区分 私有化 / 要约 / 供股权（无需改数据库枚举）。
function classifyHkArbitrageSubtype(title, strategyType) {
  if (strategyType === 'hk_rights') return 'rights';
  if (strategyType && strategyType !== 'hk_privatisation') return null;
  const text = normalizeArbitrageTitle(title);
  if (/私有化|privatisation|privatization|计划安排|注销价|scheme of arrangement/i.test(text)) return 'privatisation';
  if (/供股|rights issue|rights subscription/i.test(text)) return 'rights';
  if (/要约|收购|部分要约|强制性现金要约|自愿现金要约|mandatory.*offer|voluntary.*offer|general offer|partial offer|cash offer|offer/i.test(text)) return 'offer';
  return 'privatisation';
}

// 对外投资公告的发布人是买方，不能以发布人的证券代码建立要约退出机会。
const BUYER_OFFER_TITLE_PATTERN = '(对外投资|對外投資|对外收购|對外收購).{0,40}(要约收购|要約收購|要约方式收购|要約方式收購)';

function isBuyerOfferAnnouncement(title) {
  return new RegExp(BUYER_OFFER_TITLE_PATTERN).test(cleanSecurityText(title));
}

function cleanSecurityText(value) {
  return String(value || '')
    .replace(/<br\s*\/?\s*>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function firstSecurityCode(value, market) {
  const clean = cleanSecurityText(value);
  const re = market === 'HK' ? /(?:^|\D)(\d{3,5})(?=\D|$)/ : /(?:^|\D)(\d{6})(?=\D|$)/;
  const match = re.exec(clean);
  if (!match) return '';
  return market === 'HK' ? match[1].padStart(5, '0') : match[1];
}

function firstSecurityName(value) {
  const first = String(value || '').split(/<br\s*\/?\s*>|\|/i)[0];
  return cleanSecurityText(first);
}

function classifyDocumentRole(title) {
  const text = cleanSecurityText(title);
  if (classifyRiskAnnouncement(text)) return 'risk';
  // “终止上市”在换股吸收合并中表示被吸收方退市，不是套利事项终止。
  if (/(完成过户|完成過戶|实施结果|實施結果|申报结果|申報結果|终止(?!上市)|終止(?!上市)|失效|撤回)/.test(text)) return 'terminal';
  if (/(收购请求权|收購請求權|现金选择权|現金選擇權).{0,20}(实施公告|實施公告|行权公告|行權公告)/.test(text)) return 'amendment';
  if (/(董事会报告|董事會報告|财务顾问|財務顧問|法律意见|法律意見|估值报告|估值報告|核查意见|核查意見)/.test(text)) return 'advice';
  if (/(修订|修訂|补充|補充|更新)/.test(text)) return 'amendment';
  if (/(要约收购报告书|要約收購報告書|交易报告书|交易報告書|换股吸收合并.*报告书|換股吸收合併.*報告書|联合公告|聯合公告|计划安排|計劃安排)/.test(text)
    && !/(摘要|差异情况|差異情況|估值报告|估值報告|核查意见|核查意見|法律意见|法律意見)/.test(text)) return 'terms';
  if (/摘要/.test(text)) return 'summary';
  if (/(预案|預案|提示性公告|进展公告|進展公告)/.test(text)) return 'proposal';
  return 'other';
}

// 监管风险公告不属于套利条款，但会影响换股合并能否继续。
// 只根据公告标题识别风险类型，不臆测调查结论。
function classifyRiskAnnouncement(title) {
  const text = cleanSecurityText(title);
  if (!text) return null;
  // “审核问询函回复/答复”是对监管问题的反馈，不是新的风险节点。
  if (classifyProgressAnnouncement(text)?.progressType === 'regulatory_query_response') return null;
  if (/(立案告知书|立案调查|调查通知书|调查告知书)/.test(text)) {
    return { riskType: 'regulatory_investigation', severity: 'high', penalty: 25, label: '监管立案调查' };
  }
  if (/(行政处罚决定书|处罚决定|行政监管措施|监管警示|监管措施)/.test(text)) {
    return { riskType: 'regulatory_action', severity: 'medium', penalty: 15, label: '监管处罚或措施' };
  }
  if (/(问询函|监管工作函|监管函)/.test(text)) {
    return { riskType: 'regulatory_query', severity: 'low', penalty: 8, label: '监管问询' };
  }
  return null;
}

// 公告进展识别：后续回复和注册/申报稿代表事项继续推进，不能按“问询”字样直接扣分。
function classifyProgressAnnouncement(title) {
  const text = cleanSecurityText(title);
  if (!text) return null;
  if (/(问询函|监管工作函|监管函).{0,16}(回复|答复)|(?:回复|答复).{0,16}(问询函|监管工作函|监管函)/.test(text)) {
    return { progressType: 'regulatory_query_response', label: '已回复监管问询', points: 8 };
  }
  if (/(报告书|报告|申请).{0,12}(注册稿|申报稿)|(注册稿|申报稿).{0,12}(报告书|报告|申请)/.test(text)) {
    return { progressType: 'registration_filing', label: '已进入注册/申报稿阶段', points: 6 };
  }
  return null;
}

function documentRolePriority(role) {
  return ({ amendment: 110, terms: 100, summary: 80, proposal: 60, advice: 30, risk: 120, other: 20, terminal: 0 })[role] || 0;
}

function eventDateAnchor(value) {
  if (!value) return '';
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10);
  const raw = String(value);
  const iso = /^\d{4}-\d{2}-\d{2}/.exec(raw);
  if (iso) return iso[0];
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? '' : parsed.toISOString().slice(0, 10);
}

function buildEventKey({ market, strategyType, canonicalCode, announcedAt, sourceKey }) {
  const code = cleanSecurityText(canonicalCode).toUpperCase();
  const anchor = eventDateAnchor(announcedAt || sourceKey);
  if (!market || !strategyType || !code || !anchor) return null;
  return [market, strategyType, code, anchor].join(':');
}

// 跨交易所与巨潮只按证券、公告日和规范化标题合并；来源原生编号仅用于同源去重。
function announcementMergeKey({ securityCode, announcedAt, title, market = 'CN' } = {}) {
  const normalizedMarket = String(market || 'CN').toUpperCase();
  const rawCode = String(securityCode || '').normalize('NFKC');
  const code = normalizedMarket === 'HK'
    ? ((rawCode.match(/\d{3,5}/) || [])[0] || '').padStart(5, '0')
    : (rawCode.match(/\d{6}/) || [])[0] || '';
  const compactDate = String(announcedAt || '').replace(/[^0-9]/g, '').slice(0, 8);
  const date = /^\d{8}$/.test(compactDate)
    ? `${compactDate.slice(0, 4)}-${compactDate.slice(4, 6)}-${compactDate.slice(6, 8)}`
    : eventDateAnchor(announcedAt);
  let normalizedTitle = cleanSecurityText(String(title || '').normalize('NFKC'));
  normalizedTitle = normalizedTitle.replace(/^(?:【[^】]*】\s*)+/, '').replace(/\s+/g, '');
  if (!code || !date || !normalizedTitle) return null;
  return `${normalizedMarket}|${code}|${date}|${normalizedTitle}`;
}

const OFFEROR_NOISE = /(目录|目錄|核查|资格|能力|诚信|評估|评估|估值|交易标的|合并方|被合并方|以下简称|以下簡稱|提供|出具|名称|股份回购报告|\.{4,}|\/)/;

function sanitizeOfferor(value) {
  const text = cleanSecurityText(value).replace(/^[”’'）)\s]+|[（(“‘'\s]+$/g, '').trim();
  if (!text || text.length < 4 || text.length > 80 || OFFEROR_NOISE.test(text)) return null;
  if (!/(有限公司|有限合伙|集团|控股|投资|基金|公司|先生|女士|Limited|Holdings|Group|Capital|Investment)$/i.test(text)) return null;
  return text;
}

function positiveNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 && n < 100000 ? n : null;
}

function validateParsedTerms(strategyType, parsed) {
  const p = { ...(parsed || {}) };
  const errors = [];
  if (p.target_code_match === false) errors.push('target_code:mismatch');
  for (const key of ['cash_offer_price', 'cash_choice_price', 'target_swap_price', 'reference_swap_price', 'swap_ratio', 'subscription_price']) {
    if (p[key] != null) {
      const value = positiveNumber(p[key]);
      if (value == null) {
        errors.push(`${key}:invalid`);
        p[key] = null;
      } else if (key !== 'swap_ratio' && Number.isInteger(value) && value >= 1900 && value <= 2100) {
        errors.push(`${key}:looks_like_year`);
        p[key] = null;
      } else {
        p[key] = value;
      }
    }
  }
  if (p.offeror) p.offeror = sanitizeOfferor(p.offeror);

  if (p.target_swap_price && p.reference_swap_price && p.swap_ratio) {
    const implied = p.target_swap_price / p.reference_swap_price;
    if (Math.abs(implied / p.swap_ratio - 1) > 0.02) errors.push('swap_ratio:mismatch');
  }

  let coreComplete = false;
  if (strategyType === 'a_cash_offer' || strategyType === 'hk_privatisation') {
    coreComplete = Boolean(p.cash_choice_price || p.cash_offer_price);
  } else if (strategyType === 'a_share_swap') {
    coreComplete = Boolean(p.cash_choice_price || (p.swap_ratio && (p.reference_codes?.length || p.reference_names?.length)));
  } else if (strategyType === 'hk_rights') {
    coreComplete = Boolean(p.subscription_price && p.rights_units_per_new_share && p.rights_codes?.length);
  }
  if (p.target_code_match === false) coreComplete = false;

  const evidenceFields = new Set((p.evidence || []).map((item) => item && item.field).filter(Boolean));
  const confidence = coreComplete && errors.length === 0
    ? Math.min(1, 0.7 + Math.min(0.3, evidenceFields.size * 0.05))
    : Math.max(0, Math.min(0.69, Number(p.confidence || 0)));
  return {
    parsed: p,
    errors,
    coreComplete,
    confidence: Math.round(confidence * 100) / 100,
    parseStatus: coreComplete && errors.length === 0 ? 'validated' : (errors.length ? 'conflict' : 'incomplete'),
  };
}

module.exports = {
  BUYER_OFFER_TITLE_PATTERN,
  isBuyerOfferAnnouncement,
  PARSER_VERSION,
  normalizeArbitrageTitle,
  isHkDelistingOnlyTitle,
  classifyHkArbitrageSubtype,
  HK_SUBTYPE_LABELS,
  cleanSecurityText,
  firstSecurityCode,
  firstSecurityName,
  classifyDocumentRole,
  classifyRiskAnnouncement,
  classifyProgressAnnouncement,
  documentRolePriority,
  buildEventKey,
  announcementMergeKey,
  sanitizeOfferor,
  validateParsedTerms,
};

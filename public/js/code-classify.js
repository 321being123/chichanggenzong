// ============================================================
// code-classify.js – 代码→品种 单一分类函数（前后端共用）
//
// 浏览器: <script src="/js/code-classify.js"> 注入全局 classifyCode
// Node:    const classifyCode = require('./public/js/code-classify.js');
//
// 返回: { type, subtype, market, marketLabel, isHK }
//   type        '股权' | '债权'
//   subtype     '股票' | '可转债' | '信用债' | 'ETF' | 'LOF' | '债券基金' | '场外基金' | '现金'
//   market      'sh' | 'sz' | 'bj' | 'hk' | 'kcb' | 'us'
//   marketLabel '沪市' | '深市' | '京市' | '港股' | '美股'
//   isHK        boolean
//
// 额外工具: classifyCode.normalizeCode(rawCode)
//   根据分类结果补齐证券代码前导零：A股/基金/可转债 6位，港股 5位，美股不变。
//   用于 Excel/图片导入时恢复被读取成数字后丢失的前导零。
//
// 这是代码分类的唯一真相源，recognizeCode / fetchQuoteByCode /
// inferSubtype 全部委托本函数，避免 4 处前缀规则漂移。
// ============================================================
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.classifyCode = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  // 港股五位代码被 Excel/AI 误读为六位数字时，仅凭代码前缀无法和 A 股区分；
  // 对导入结果同时有证券名称的场景，用已知港股名称恢复正确代码。
  var HK_NAME_CODE_ALIASES = {
    '深圳国际': '00152',
    '深圳國際': '00152',
    '深圳国际控股': '00152',
    '深圳國際控股': '00152'
  };

  function extractExplicitExchange(rawCode) {
    var s = String(rawCode == null ? '' : rawCode).trim().toUpperCase();
    var m = /\.(SH|SZ|BJ|HK)$/i.exec(s) || /^(SH|SZ|BJ|HK)(?=\d)/i.exec(s);
    return m ? m[1].toUpperCase() : null;
  }

  function cleanCode(rawCode) {
    return String(rawCode == null ? '' : rawCode).trim().toUpperCase()
      .replace(/\.(SH|SZ|BJ|HK|US)$/i, '')
      .replace(/^(SH|SZ|BJ|HK|US)/i, '');
  }

  function normalizeInstrumentName(rawName) {
    return String(rawName == null ? '' : rawName).trim().replace(/\s+/g, '');
  }

  function resolveCode(rawCode, rawName) {
    var code = cleanCode(rawCode);
    var alias = HK_NAME_CODE_ALIASES[normalizeInstrumentName(rawName)];
    if (/^\d+$/.test(code) && alias) return alias;
    return code;
  }

  // 交易所代码段（按六位交易代码）：
  // - 沪市 5xxxxx：基金、ETF、LOF、基础设施 REITs（含后续扩展段）；
  // - 深市 15/16/17xxxxx：基金、ETF、LOF；180/181xxx：基础设施/商业不动产基金；184xxx：封闭式基金。
  // 这些代码不能按普通股票的“6/9 沪市、其余深市”规则推断。
  var FUND_ETF_SQL_PREFIX = '^(5|15|16|17|180|181|184)';

  function isFundEtfCode(rawCode) {
    var code = resolveCode(rawCode);
    return /^\d{6}$/.test(code) && (code.charAt(0) === '5' || /^(15|16|17|180|181|184)/.test(code));
  }

  // 可转债/债券基金与 ETF 仍是基金份额，行情和费用走基金口径；但资产类别属于债权。
  // 只按名称识别“债券基金/可转债基金/债券ETF”，避免把名称含“债”的股票误归类。
  var BOND_FUND_NAME = /(可转债|转债|债券|纯债|信用债|国债|政金债|金融债|利率债|短债|中短债)/;
  var FUND_NAME = /(基金|ETF|LOF)/i;
  function isBondFundName(rawName) {
    var name = normalizeInstrumentName(rawName);
    if (!name || !BOND_FUND_NAME.test(name)) return false;
    return FUND_NAME.test(name);
  }

  var MARKET_LABELS = {
    sh: '沪市',
    kcb: '沪市',
    sz: '深市',
    bj: '京市',
    hk: '港股',
    us: '美股',
  };
  var LEGACY_MARKET_SUBTYPES = { '沪市': true, '深市': true, '京市': true, '港股': true, '美股': true, 'A股': true };

  function marketLabelFromShort(m) {
    return MARKET_LABELS[String(m || '').toLowerCase()] || '';
  }

  function normalizeMarketLabel(rawMarket, rawSubtype, rawCode) {
    var m = String(rawMarket || '').trim();
    if (m === '沪市' || m === '深市' || m === '京市' || m === '港股' || m === '美股') return m;
    var mapped = marketLabelFromShort(m);
    if (mapped) return mapped;
    var s = String(rawSubtype || '').trim();
    if (s === '沪市' || s === '深市' || s === '京市' || s === '港股' || s === '美股') return s;
    if (s === '现金' || s === '场外基金') return '';
    if (rawCode) {
      var info = classifyCode(rawCode);
      if (info && info.marketLabel) return info.marketLabel;
    }
    return '';
  }

  function normalizeSubtype(rawSubtype) {
    var s = String(rawSubtype || '').trim();
    if (!s) return '';
    if (LEGACY_MARKET_SUBTYPES[s]) return '股票';
    if (s === '基金/ETF') return 'ETF';
    return s;
  }

  function isHkMarketOrSubtype(objOrMarket, subtype, code) {
    if (objOrMarket && typeof objOrMarket === 'object') {
      return isHkMarketOrSubtype(objOrMarket.market, objOrMarket.subtype, objOrMarket.code);
    }
    var m = String(objOrMarket || '').trim();
    var s = String(subtype || '').trim();
    if (m === '港股' || m.toUpperCase() === 'HK' || s === '港股') return true;
    if (!m && !s && code) {
      var info = classifyCode(code);
      return !!(info && info.isHK);
    }
    return false;
  }

  function isUsMarketOrSubtype(objOrMarket, subtype, code) {
    if (objOrMarket && typeof objOrMarket === 'object') {
      return isUsMarketOrSubtype(objOrMarket.market, objOrMarket.subtype, objOrMarket.code);
    }
    var m = String(objOrMarket || '').trim();
    var s = String(subtype || '').trim();
    if (m === '美股' || m.toUpperCase() === 'US' || s === '美股') return true;
    if (!m && !s && code) {
      var info = classifyCode(code);
      return !!(info && info.market === 'us');
    }
    return false;
  }

  function classifyCode(rawCode) {
    if (!rawCode) return null;
    var rawName = arguments.length > 1 ? arguments[1] : '';
    var code = resolveCode(rawCode, rawName);
    if (!code) return null;

    var len = code.length;
    var first1 = code.substring(0, 1);
    var first2 = code.substring(0, 2);
    var first3 = code.substring(0, 3);
    var isHK = /^\d{1,5}$/.test(code);
    var isUS = /^[A-Z]{1,4}$/.test(code);

    var type = '股权', subtype = '股票', market = 'sz';

    if (isHK) {
      type = '股权'; subtype = '股票'; market = 'hk';
    } else if (isUS) {
      type = '股权'; subtype = '股票'; market = 'us';
    } else if (first3 === '123' || first3 === '127' || first2 === '11' || first2 === '12') {
      // 可转债（沪市 11x/113x，深市 12x）
      type = '债权'; subtype = '可转债'; market = 'sz';
      if (first1 === '1' && (first2 === '11' || first3 === '113')) market = 'sh';
    } else if (first2 === '13') {
      type = '债权'; subtype = '信用债'; market = 'sh';
    } else if (isFundEtfCode(code)) {
      if (isBondFundName(rawName)) {
        type = '债权'; subtype = '债券基金'; market = first1 === '5' ? 'sh' : 'sz';
      } else {
        type = '股权'; subtype = 'ETF'; market = first1 === '5' ? 'sh' : 'sz';
      }
    } else if (isBondFundName(rawName)) {
      // 场外债券基金/债券型基金：名称明确带“基金/ETF/LOF”，代码不在场内基金段。
      type = '债权'; subtype = '债券基金'; market = first1 === '5' ? 'sh' : 'sz';
    } else if (first3 === '688' || first1 === '6') {
      type = '股权'; subtype = '股票'; market = (first3 === '688') ? 'kcb' : 'sh';
    } else if (first2 === '00' || first2 === '30') {
      type = '股权'; subtype = '股票'; market = 'sz';
    } else if (first2 === '20') {
      // 深市 B 股
      type = '股权'; subtype = '股票'; market = 'sz';
    } else if (first3 === '900') {
      // 沪市 B 股
      type = '股权'; subtype = '股票'; market = 'sh';
    } else if (/^1895/.test(code)) {
      // 深市跨境债券：189500-189999（其余 1xxxxx 代码段不能仅凭首位臆测）
      type = '债权'; subtype = '信用债'; market = 'sz';
    } else if (first3 === '920' || first1 === '4' || first1 === '8') {
      type = '股权'; subtype = '股票'; market = 'bj';
    } else {
      // 其他 6 位数字按沪市兼容规则处理，具体基金/ETF 前缀已在上面单独覆盖
      type = '股权'; subtype = '股票'; market = 'sh';
    }

    var explicitEx = extractExplicitExchange(rawCode);
    if (explicitEx && type === '股权' && subtype === '股票' && market !== 'us' && first2 === '00') {
      if (explicitEx === 'SH' && market !== 'sh') {
        market = 'sh'; isHK = false;
      } else if (explicitEx === 'SZ' && market !== 'sz') {
        market = 'sz'; isHK = false;
      }
    }

    return { type: type, subtype: subtype, market: market, marketLabel: marketLabelFromShort(market), isHK: isHK };
  }

  function normalizeCode(rawCode, rawName) {
    if (!rawCode) return rawCode;
    var code = resolveCode(rawCode, rawName);
    if (!code) return code;

    var info = classifyCode(code, rawName);
    if (!info) return code;

    var padded = code;
    if (info.market === 'us') return code;
    if (info.isHK) padded = code.padStart(5, '0');
    else if (/^\d+$/.test(code)) padded = code.padStart(6, '0');

    var explicitEx = extractExplicitExchange(rawCode);
    if (explicitEx && info.type === '股权' && info.subtype === '股票' && info.market !== 'us' && code.substring(0, 2) === '00') {
      var bareMarket = info.market === 'kcb' ? 'sh' : info.market;
      if (explicitEx.toLowerCase() !== bareMarket) {
        return padded + '.' + explicitEx;
      }
    }
    return padded;
  }

  classifyCode.normalizeCode = normalizeCode;
  classifyCode.isFundEtfCode = isFundEtfCode;
  classifyCode.FUND_ETF_SQL_PREFIX = FUND_ETF_SQL_PREFIX;
  classifyCode.marketLabelFromShort = marketLabelFromShort;
  classifyCode.normalizeMarketLabel = normalizeMarketLabel;
  classifyCode.normalizeSubtype = normalizeSubtype;
  classifyCode.isHkMarketOrSubtype = isHkMarketOrSubtype;
  classifyCode.isUsMarketOrSubtype = isUsMarketOrSubtype;
  classifyCode.MARKET_OPTIONS = ['沪市', '深市', '京市', '港股', '美股'];
  classifyCode.SUBTYPE_OPTIONS = ['股票', '可转债', '信用债', '债券基金', 'ETF', 'LOF', '场外基金', '现金'];

  return classifyCode;
});

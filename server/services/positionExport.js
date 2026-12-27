// 持仓导出行的纯函数装配（Excel 导出与本人持仓开放 API 共用同一份结构化结果）。
// 唯一职责：把服务端统一估值结果转成结构化持仓与导出行，并如实标出缺价与不完整。
// 设计约束：缺价时不得回填旧持仓价、不得输出 0 或按部分金额算比例——
// 否则导出会重新形成第二套价格，看起来还是完整的。
const { toTsCode } = require('./market');
const { isHkMarketOrSubtype } = require('../../public/js/code-classify');

const HEADER = ['代码', '代码', '正股/转债名称', '现价', '持有数量', '人民币市值', '持仓比例', '类型', '细类'];

function closeUpdateExportNotice(valuation) {
  const v = valuation || {};
  const codes = Array.isArray(v.untrustedCodes) ? v.untrustedCodes : [];
  const prices = v.prices || {};
  if (!codes.length || Number(v.missingCount) > 0 || (v.missing || []).length || (v.conflicts || []).length) return '';
  if ((v.reasonCodes || []).some(reason =>
    reason !== 'price_date_before_expected_close' &&
    reason !== 'price_not_confirmed' &&
    reason !== 'price_manual_delisted'
  )) return '';
  const statuses = codes.map(code => prices[code] && prices[code].closeConfirmationStatus);
  if (!statuses.every(s => s === 'intraday_quote_pending' || s === 'close_updating' || s === 'close_price_missing')) return '';
  if (statuses.includes('close_price_missing')) return '今日收盘价暂缺，暂按最近收盘价计算，仅供参考';
  if (statuses.includes('intraday_quote_pending')) return '行情更新中，暂按最近收盘价计算，仅供参考';
  return '今日收盘价更新中，暂按最近收盘价计算，仅供参考';
}

function positionCloseStatus(position, valuation) {
  if (position && position.closeConfirmationStatus) return String(position.closeConfirmationStatus);
  const prices = (valuation && valuation.prices) || {};
  const bare = String((position && position.code) || '').replace(/\.(SH|SZ|BJ|HK)$/i, '');
  const matched = Object.keys(prices).find(k => k === bare || k.endsWith('|' + bare));
  return matched && prices[matched] && prices[matched].closeConfirmationStatus
    ? String(prices[matched].closeConfirmationStatus)
    : '';
}

function round2(value) {
  return Math.round(Number(value) * 100) / 100;
}

function round4(value) {
  return Math.round(Number(value) * 10000) / 10000;
}

function buildStructuredPositionExport(result) {
  const data = result || {};
  const valuation = data.valuation || {};
  // 汇率必须是服务端可核实的同批汇率：账户默认值（0.868 之类）不能拿来算人民币市值。
  const rateConfirmed = data.hkRateConfirmed === true;
  const hkRate = Number(data.hkRate) > 0 ? Number(data.hkRate) : null;
  const closeUpdateNotice = closeUpdateExportNotice(valuation);
  const positions = (data.positions || []).filter(position => Number(position.quantity) > 0);
  const structuredPositions = [];
  const missingCodes = [];
  const fxMissingCodes = [];
  let positionValue = 0;

  for (const position of positions) {
    const code = position.code == null ? '' : String(position.code);
    const canonicalCode = toTsCode(code);
    const suffix = canonicalCode.startsWith(code) ? canonicalCode.slice(code.length) : '';
    const tsCode = code + suffix;
    const isHk = isHkMarketOrSubtype(position);
    const currency = isHk ? 'HKD' : 'CNY';
    const quantity = Number(position.quantity) || 0;
    const price = Number(position.price);
    const name = position.name || '';
    const type = position.type || '';
    const subtype = position.subtype || '';

    if (!(price > 0)) {
      missingCodes.push(code);
      structuredPositions.push({
        code,
        ts_code: tsCode,
        name,
        price: null,
        currency,
        price_display: '缺价',
        quantity,
        market_value: null,
        ratio: null,
        type,
        subtype,
      });
      continue;
    }

    // 价格存在但资格不足（遗留未核验/兼容持仓价/过期参考价/派生价）时，
    // 只能显示这个参考价本身，不得据此输出市值和比例——否则导出里会出现“看起来已完成”的金额；
    // 仅当整批仅处于正常收盘更新期（closeUpdateNotice 非空）且该标的有最近已确认收盘价时，允许暂按最近收盘价计算并在备注中说明。
    const quality = String(position.priceQuality || '');
    const qualified = ['confirmed', 'candidate', 'manual_delisted'].includes(quality);
    const closeStatus = positionCloseStatus(position, valuation);
    const usingFallbackClose = !qualified &&
      Boolean(closeUpdateNotice) &&
      quality === 'stale_reference' &&
      ['intraday_quote_pending', 'close_updating', 'close_price_missing'].includes(closeStatus);

    if (!qualified && !usingFallbackClose) {
      missingCodes.push(code);
      const label = isHk ? 'HK$' + price.toFixed(2) : price.toFixed(2);
      structuredPositions.push({
        code,
        ts_code: tsCode,
        name,
        price,
        currency,
        price_display: label + '（未确认）',
        quantity,
        market_value: null,
        ratio: null,
        type,
        subtype,
      });
      continue;
    }

    if (isHk && (!rateConfirmed || !(hkRate > 0))) {
      // 缺汇率/汇率未确认：只能给出原币价格，人民币市值与比例一律留空并说明原因。
      fxMissingCodes.push(code);
      structuredPositions.push({
        code,
        ts_code: tsCode,
        name,
        price,
        currency,
        price_display: 'HK$' + price.toFixed(2) + '（汇率未确认）',
        quantity,
        market_value: null,
        ratio: null,
        type,
        subtype,
      });
      continue;
    }

    const marketValue = price * quantity * (isHk ? hkRate : 1);
    positionValue += marketValue;
    const basePriceLabel = isHk ? 'HK$' + price.toFixed(2) : price.toFixed(2);
    const displayPrice = position.priceQuality === 'manual_delisted'
      ? price + '（退市固定价）'
      : (usingFallbackClose ? basePriceLabel + '（暂按最近收盘价）' : basePriceLabel);

    structuredPositions.push({
      code,
      ts_code: tsCode,
      name,
      price,
      currency,
      price_display: displayPrice,
      quantity,
      market_value: round2(marketValue),
      ratio: null,
      type,
      subtype,
    });
  }

  // 完整估值或正常收盘更新期（按最近收盘价暂算）允许输出比例；真实缺价/失败时 totalAsset 与比例均留空。
  const hasUnconfirmedFx = fxMissingCodes.length > 0;
  const complete = Boolean(valuation && valuation.complete === true) && data.totalAsset != null && !hasUnconfirmedFx;
  let totalAsset = null;
  let ratioBase = null;
  if (complete) {
    const declared = Number(data.totalAsset);
    totalAsset = declared > 0 ? declared : (missingCodes.length === 0 ? positionValue : null);
    ratioBase = totalAsset;
  } else if (closeUpdateNotice && missingCodes.length === 0 && fxMissingCodes.length === 0) {
    const partial = Number(data.totalAssetPartial);
    ratioBase = partial > 0 ? partial : (positionValue + (Number(data.cash) || 0));
  }

  for (const item of structuredPositions) {
    item.ratio = ratioBase > 0 && item.market_value != null ? round4(item.market_value / ratioBase) : null;
  }

  const cashRounded = round2(Number(data.cash) || 0);
  const cashRatio = ratioBase > 0 ? round4(cashRounded / ratioBase) : null;

  let valuationStatus = 'incomplete';
  let valuationNotice = '';
  if (complete) {
    valuationStatus = 'complete';
    valuationNotice = '';
  } else if (fxMissingCodes.length === 0 && closeUpdateNotice && missingCodes.length === 0) {
    valuationStatus = 'provisional';
    valuationNotice = closeUpdateNotice;
  } else if (fxMissingCodes.length === 0 && closeUpdateNotice) {
    valuationStatus = 'incomplete';
    valuationNotice = closeUpdateNotice;
  } else {
    valuationStatus = 'incomplete';
    const parts = [];
    if (missingCodes.length > 0) parts.push(missingCodes.length + ' 只证券缺价或价格未确认');
    if (fxMissingCodes.length > 0) parts.push(fxMissingCodes.length + ' 只港股缺可核实的港币汇率');
    const gap = parts.length > 0 ? parts.join('，') : '估值数据不完整';
    valuationNotice = '⚠ 估值不完整：' + gap + '，合计与比例未计算';
  }

  return {
    positions: structuredPositions,
    cash: cashRounded,
    cash_ratio: cashRatio,
    complete,
    valuation_status: valuationStatus,
    valuation_notice: valuationNotice,
    as_of: valuation.asOf || null,
    expected_close_dates: valuation.expectedCloseDates || null,
    hk_rate_date: data.hkRateDate || null,
    hk_rate_confirmed: rateConfirmed,
    missingCodes,
    fxMissingCodes,
    positionValue,
    totalAsset,
  };
}

function buildPositionExport(result) {
  const structured = buildStructuredPositionExport(result);
  const rows = [HEADER.slice()];

  for (const item of structured.positions) {
    rows.push([
      item.code,
      item.ts_code,
      item.name,
      item.price_display,
      item.quantity,
      item.market_value,
      item.ratio,
      item.type,
      item.subtype,
    ]);
  }

  rows.push([null, null, null, null, null, structured.cash, structured.cash_ratio, '债权', '现金']);
  if (!structured.complete && structured.valuation_notice) {
    rows.push([null, null, structured.valuation_notice, null, null, null, null, '提示', '']);
  }

  return {
    rows,
    complete: structured.complete,
    missingCodes: structured.missingCodes,
    fxMissingCodes: structured.fxMissingCodes,
    positionValue: structured.positionValue,
    totalAsset: structured.totalAsset,
    structured,
  };
}

// 开放 API 严格白名单投影：禁止透传原始账户对象、交易流水、备注、成本、盈亏、内部持仓 ID 或资产合计。
function formatHoldingsApiPayload(structured, meta = {}) {
  const mode = meta.mode === 'full' ? 'full' : 'desensitized';
  const includeFull = mode === 'full';
  const positions = (structured.positions || []).map(item => {
    const out = {
      code: item.code,
      ts_code: item.ts_code,
      name: item.name,
      price: item.price,
      currency: item.currency,
      price_display: item.price_display,
      ratio: item.ratio,
      type: item.type,
      subtype: item.subtype,
    };
    if (includeFull) {
      out.quantity = item.quantity;
      out.market_value = item.market_value;
    }
    return out;
  });

  const payload = {
    account_id: meta.accountId != null ? String(meta.accountId) : null,
    account_name: meta.accountName != null ? String(meta.accountName) : null,
    access: meta.access || mode,
    mode,
    data_updated_at: meta.dataUpdatedAt || null,
    as_of: structured.as_of || null,
    complete: structured.complete === true,
    valuation_status: structured.valuation_status || 'incomplete',
    expected_close_dates: structured.expected_close_dates || null,
    hk_rate_date: structured.hk_rate_date || null,
    hk_rate_confirmed: structured.hk_rate_confirmed === true,
    missing_codes: Array.isArray(structured.missingCodes) ? structured.missingCodes.slice() : [],
    fx_missing_codes: Array.isArray(structured.fxMissingCodes) ? structured.fxMissingCodes.slice() : [],
    valuation_notice: structured.valuation_notice || '',
    cash_ratio: structured.cash_ratio,
    positions,
  };
  if (includeFull) {
    payload.cash = structured.cash;
  }
  return payload;
}

module.exports = {
  buildStructuredPositionExport,
  buildPositionExport,
  formatHoldingsApiPayload,
  EXPORT_HEADER: HEADER,
};

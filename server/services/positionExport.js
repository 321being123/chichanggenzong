// 持仓导出行的纯函数装配（Excel 导出用）。
// 唯一职责：把服务端统一估值结果转成导出行，并如实标出缺价与不完整。
// 设计约束：缺价时不得回填旧持仓价、不得输出 0 或按部分金额算比例——
// 否则导出会重新形成第二套价格，看起来还是完整的。
const { toTsCode } = require('./market');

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

function buildPositionExport(result) {
  const data = result || {};
  // 汇率必须是服务端可核实的同批汇率：账户默认值（0.868 之类）不能拿来算人民币市值。
  const rateConfirmed = data.hkRateConfirmed === true;
  const hkRate = Number(data.hkRate) > 0 ? Number(data.hkRate) : null;
  const closeUpdateNotice = closeUpdateExportNotice(data.valuation);
  const positions = (data.positions || []).filter(position => Number(position.quantity) > 0);
  const rows = [HEADER.slice()];
  const missingCodes = [];
  const fxMissingCodes = [];
  let positionValue = 0;

  for (const position of positions) {
    const code = position.code || '';
    const canonicalCode = toTsCode(code);
    const suffix = canonicalCode.startsWith(code) ? canonicalCode.slice(code.length) : '';
    const quantity = Number(position.quantity) || 0;
    const price = Number(position.price);
    if (!(price > 0)) {
      missingCodes.push(code);
      rows.push([code, code + suffix, position.name || '', '缺价', quantity, null, null,
        position.type || '', position.subtype || '']);
      continue;
    }
    // 价格存在但资格不足（遗留未核验/兼容持仓价/过期参考价/派生价）时，
    // 只能显示这个参考价本身，不得据此输出市值和比例——否则导出里会出现“看起来已完成”的金额；
    // 仅当整批仅处于正常收盘更新期（closeUpdateNotice 非空）且该标的有最近已确认收盘价时，允许暂按最近收盘价计算并在备注中说明。
    const quality = String(position.priceQuality || '');
    const qualified = ['confirmed', 'candidate', 'manual_delisted'].includes(quality);
    const closeStatus = positionCloseStatus(position, data.valuation);
    const usingFallbackClose = !qualified &&
      Boolean(closeUpdateNotice) &&
      quality === 'stale_reference' &&
      ['intraday_quote_pending', 'close_updating', 'close_price_missing'].includes(closeStatus);
    const isHk = require('../../public/js/code-classify').isHkMarketOrSubtype(position);
    if (!qualified && !usingFallbackClose) {
      missingCodes.push(code);
      const label = isHk ? 'HK$' + price.toFixed(2) : price.toFixed(2);
      rows.push([code, code + suffix, position.name || '', label + '（未确认）', quantity, null, null,
        position.type || '', position.subtype || '']);
      continue;
    }
    if (isHk && (!rateConfirmed || !(hkRate > 0))) {
      // 缺汇率/汇率未确认：只能给出原币价格，人民币市值与比例一律留空并说明原因。
      fxMissingCodes.push(code);
      rows.push([code, code + suffix, position.name || '',
        'HK$' + price.toFixed(2) + '（汇率未确认）', quantity, null, null,
        position.type || '', position.subtype || '']);
      continue;
    }
    const marketValue = price * quantity * (isHk ? hkRate : 1);
    positionValue += marketValue;
    const basePriceLabel = isHk ? 'HK$' + price.toFixed(2) : price.toFixed(2);
    const displayPrice = position.priceQuality === 'manual_delisted'
      ? price + '（退市固定价）'
      : (usingFallbackClose ? basePriceLabel + '（暂按最近收盘价）' : basePriceLabel);
    rows.push([code, code + suffix, position.name || '', displayPrice,
      quantity, Math.round(marketValue * 100) / 100, null, position.type || '', position.subtype || '']);
  }

  // 完整估值或正常收盘更新期（按最近收盘价暂算）允许输出比例；真实缺价/失败时 totalAsset 与比例均留空。
  const complete = Boolean(data.valuation && data.valuation.complete === true) && data.totalAsset != null;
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
  for (const row of rows.slice(1)) {
    row[6] = ratioBase > 0 && row[5] != null ? Math.round(row[5] / ratioBase * 10000) / 10000 : null;
  }

  const cash = Number(data.cash) || 0;
  rows.push([null, null, null, null, null, Math.round(cash * 100) / 100,
    ratioBase > 0 ? Math.round(cash / ratioBase * 10000) / 10000 : null, '债权', '现金']);
  if (!complete) {
    const neutralNotice = fxMissingCodes.length === 0 ? closeUpdateNotice : '';
    if (neutralNotice) {
      rows.push([null, null, neutralNotice, null, null, null, null, '提示', '']);
    } else {
      const parts = [];
      if (missingCodes.length > 0) parts.push(missingCodes.length + ' 只证券缺价或价格未确认');
      if (fxMissingCodes.length > 0) parts.push(fxMissingCodes.length + ' 只港股缺可核实的港币汇率');
      const gap = parts.length > 0 ? parts.join('，') : '估值数据不完整';
      rows.push([null, null, '⚠ 估值不完整：' + gap + '，合计与比例未计算', null, null, null, null, '提示', '']);
    }
  }

  return { rows, complete, missingCodes, fxMissingCodes, positionValue, totalAsset };
}

module.exports = { buildPositionExport, EXPORT_HEADER: HEADER };

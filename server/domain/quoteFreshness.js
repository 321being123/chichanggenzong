'use strict';
// 报价时效与“今日涨跌”唯一口径（统一行情数据层）：
//   1) 报价属于哪个上海业务日，只看报价自身的 quote_time（不是抓取时间 fetched_at）；
//   2) 只有报价日期等于参照日（默认今天，上海时区）才给出今日涨跌 todayChange；
//   3) 真实平盘 change=0 保留为 0；昨日重新抓取的行情、跨日缓存、缺失或非法时间一律不给今日涨跌（null）；
//   4) 行情价格本身不因本规则改变，仍由统一估值按原规则决定采用价。
const CoreDate = require('../../public/shared/core-date.js');

function quoteDateOf(value) {
  const raw = value && typeof value === 'object' ? value.quote_time : value;
  if (!raw) return null;
  const date = raw instanceof Date ? raw : new Date(raw);
  if (Number.isNaN(date.getTime())) return null;
  return CoreDate.dateInZone(date, 'Asia/Shanghai');
}

function todayReferenceDate(referenceDate) {
  if (referenceDate) {
    const normalized = CoreDate.normalizeBusinessDate(referenceDate);
    if (normalized) return normalized;
  }
  return CoreDate.todayInZone('Asia/Shanghai');
}

function todayChangeOf(quote, referenceDate) {
  if (!quote) return null;
  const change = quote.change;
  if (change == null || !Number.isFinite(Number(change))) return null;
  const date = quoteDateOf(quote);
  if (!date) return null;
  return date === todayReferenceDate(referenceDate) ? Number(change) : null;
}

function withQuoteFreshness(quote, referenceDate) {
  const quoteDate = quoteDateOf(quote);
  return {
    ...quote,
    quoteDate,
    todayChange: quoteDate && quoteDate === todayReferenceDate(referenceDate)
      ? todayChangeOf(quote, referenceDate)
      : null,
  };
}

module.exports = { quoteDateOf, todayChangeOf, withQuoteFreshness };

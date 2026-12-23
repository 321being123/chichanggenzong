'use strict';

// #299：A 股新股上市提醒应用服务（迁入 server/application/ 并复用 ipoRepository，消除直连 SQL 与架构门禁越界）。
// 仅基于已确认的上市日期（非预计、非延期/取消/撤回）在两个时点发送幂等站内通知：
//   1) 上市前一个交易日晚间（>= 18:00 Asia/Shanghai）：跨周末/假日用「下一交易日」，次日用「明日」；
//   2) 上市当天开盘前（07:30 - 09:30 Asia/Shanghai）：今日上市提醒。
const CoreDate = require('../../public/shared/core-date');
const { isCnTradingDate } = require('../services/marketState');
const ipoRepository = require('../repositories/ipoRepository');
const { dispatchSecurityEvent } = require('./securityEventSubscriptionService');

const EXCLUDED_STATUSES = new Set(['postponed', 'cancelled', 'canceled', 'withdrawn', 'excluded']);

function shiftIsoDate(dateStr, days) {
  const base = new Date(`${dateStr}T00:00:00Z`);
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

function calendarDayDiff(fromDate, toDate) {
  const a = Date.parse(`${fromDate}T00:00:00Z`);
  const b = Date.parse(`${toDate}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round((b - a) / 86400000);
}

function previousCnTradingDate(listingDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(listingDate || ''))) return null;
  for (let offset = 1; offset <= 15; offset++) {
    const candidate = shiftIsoDate(listingDate, -offset);
    if (isCnTradingDate(candidate)) return candidate;
  }
  return null;
}

function buildIpoListingReminderPlan(rows, now = new Date()) {
  const today = CoreDate.todayInZone('Asia/Shanghai', now);
  const clock = CoreDate.dateTimeInZone(now, 'Asia/Shanghai').slice(11, 16);
  const plan = [];
  for (const row of rows || []) {
    if (!row || !row.instrument_id || !row.security_code) continue;
    const market = String(row.market_code || 'CN').toUpperCase();
    if (market !== 'CN') continue;
    const listingDate = row.listing_date ? String(row.listing_date).slice(0, 10) : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(listingDate)) continue;
    if (row.listing_date_is_estimated) continue;
    const status = String(row.ipo_status || '').trim().toLowerCase();
    if (EXCLUDED_STATUSES.has(status)) continue;

    const code = String(row.security_code).trim();
    const name = String(row.security_name || code).trim();
    const canonicalCode = String(row.canonical_code || (
      /^(6|68)/.test(code) ? `${code}.SH` : (/^(4|8|92)/.test(code) ? `${code}.BJ` : `${code}.SZ`)
    )).trim().toUpperCase();
    const prevTradingDay = previousCnTradingDate(listingDate);

    if (today === prevTradingDay && clock >= '18:00') {
      const diff = calendarDayDiff(today, listingDate);
      const dayLabel = diff === 1 ? '明日' : '下一交易日';
      plan.push({
        stage: 'eve',
        instrumentId: String(row.instrument_id),
        canonicalCode,
        securityName: name,
        eventKind: 'ipo_listing',
        level: 'important',
        sourceEventId: `ipo_listing:${listingDate}:eve`,
        revision: 1,
        title: `新股${dayLabel}上市提醒：${name}`,
        summary: `您关注的 ${name}（${code}）将于${dayLabel}（${listingDate}）上市，请留意。`,
        listingDate,
      });
    } else if (today === listingDate && clock >= '07:30' && clock < '09:30') {
      plan.push({
        stage: 'morning',
        instrumentId: String(row.instrument_id),
        canonicalCode,
        securityName: name,
        eventKind: 'ipo_listing',
        level: 'important',
        sourceEventId: `ipo_listing:${listingDate}:morning`,
        revision: 1,
        title: `新股今日上市提醒：${name}`,
        summary: `您关注的 ${name}（${code}）今日（${listingDate}）上市，请留意。`,
        listingDate,
      });
    }
  }
  return plan;
}

async function loadConfirmedUpcomingCnIpos(today, queryFn = null) {
  const maxDate = shiftIsoDate(today, 15);
  const res = await ipoRepository.listConfirmedUpcomingCnIpos(
    { fromDate: today, toDate: maxDate },
    queryFn ? { query: queryFn } : undefined
  );
  return (res && res.rows) || [];
}

async function dispatchIpoListingReminders({ now = new Date(), rows = null, queryFn = null, dispatchFn = dispatchSecurityEvent } = {}) {
  const today = CoreDate.todayInZone('Asia/Shanghai', now);
  const candidates = Array.isArray(rows) ? rows : await loadConfirmedUpcomingCnIpos(today, queryFn);
  const plan = buildIpoListingReminderPlan(candidates, now);
  let sent = 0;
  let matched = 0;
  const errors = [];
  for (const item of plan) {
    try {
      const res = await dispatchFn({
        instrumentId: item.instrumentId,
        canonicalCode: item.canonicalCode,
        securityName: item.securityName,
        eventKind: item.eventKind,
        level: item.level,
        sourceEventId: item.sourceEventId,
        revision: item.revision,
        title: item.title,
        summary: item.summary,
        publishedAt: null,
      });
      matched += Number(res && res.matchedCount || 0);
      sent += Number(res && res.insertedRecipients || 0);
    } catch (err) {
      errors.push({ code: item.canonicalCode, stage: item.stage, error: err && err.message ? err.message : String(err) });
    }
  }
  return { ok: errors.length === 0, planned: plan.length, matched, sent, errors };
}

module.exports = {
  previousCnTradingDate,
  buildIpoListingReminderPlan,
  loadConfirmedUpcomingCnIpos,
  dispatchIpoListingReminders,
};

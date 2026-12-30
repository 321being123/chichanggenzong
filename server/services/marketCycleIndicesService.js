'use strict';

const crypto = require('crypto');
const { MARKET_INDICES, MARKET_OVERVIEW_ITEMS, findMarketIndex } = require('../domain/marketIndexCatalog');
const { buildIndexOverviewItem } = require('../domain/marketCycleIndices');
const marketStrategyRepository = require('../repositories/marketStrategyRepository');
const marketStateRepository = require('../repositories/marketStateRepository');
const datasetRevisionRepository = require('../repositories/datasetRevisionRepository');
const marketDatasets = require('../dataAccess/marketDatasets');
const marketState = require('./marketState');
const { loadHolidays } = require('../config/holidays');
const requestTiming = require('./requestTiming');
const { publicReadCache, publishDatasetInvalidation } = require('../db/publicReadCache');
const { DATASET_REVISION_KEYS } = require('../domain/datasetRevisionKeys');
const CoreDate = require('../../public/shared/core-date.js');

const STORAGE_CODES = MARKET_INDICES.map(item => item.storageCode);
// 默认 15 分钟共享缓存（全站共用一份 market_quote_cache，最多每 15 分钟合并发 1 次请求）
const DEFAULT_INDEX_REALTIME_TTL_MS = 15 * 60 * 1000;
const MANUAL_REFRESH_COOLDOWN_MS = 60 * 1000;
const INDICES_HISTORY_NS = 'common_indices:history_base';
const INDICES_SINGLE_NS = 'common_indices:single_history';
const INDICES_CATALOG_VERSION = 'v2';

publicReadCache.bindDatasetToNamespaces(DATASET_REVISION_KEYS.COMMON_INDICES_HISTORY, [INDICES_HISTORY_NS, INDICES_SINGLE_NS]);
publicReadCache.bindDatasetToNamespaces(DATASET_REVISION_KEYS.COMMON_INDICES_CN10Y, [INDICES_HISTORY_NS, INDICES_SINGLE_NS]);

let _lastManualRefreshAt = 0;
let _lastKnownHkCalendarSig = null;

function getIndexRealtimeTtlMs() {
  return Math.max(60 * 1000, Number(process.env.INDEX_REALTIME_TTL_MS) || DEFAULT_INDEX_REALTIME_TTL_MS);
}

function isMarketOpenedToday(state) {
  if (!state || state.status !== 'open') return false;
  if (state.isTradingNow || state.isAfterMarketClose) return true;
  // 开盘时刻（含午休期间）：09:30 及以后即视为当日已开盘
  return typeof state.time === 'string' && state.time >= '09:30';
}

// 报价时间可能是腾讯解析出的 ISO 文本，也可能是缓存表读回的 Date；统一换算为上海时间文本，
// 不能对 Date 直接 String() 再正则截取（会得到 "Fri Dec 04 ..." 导致日期校验失效）。
function quoteDateTimeText(quoteTime) {
  if (quoteTime == null || quoteTime === '') return null;
  return CoreDate.dateTimeInZone(quoteTime, 'Asia/Shanghai') || null;
}

function quoteDateCN(quoteTime) {
  const text = quoteDateTimeText(quoteTime);
  return text ? text.slice(0, 10) : null;
}

function formatDateTimeCN(quoteTime) {
  const text = quoteDateTimeText(quoteTime);
  return text ? text.slice(0, 16) : null;
}

function pickQuoteForIndex(quoteMap, meta) {
  if (!quoteMap || !meta) return null;
  const candidates = [
    meta.tencentCode,
    meta.tencentCode && meta.tencentCode.toLowerCase(),
    meta.indexCode,
    meta.indexCode && meta.indexCode.toUpperCase(),
    meta.storageCode,
  ].filter(Boolean);
  for (const key of candidates) {
    const q = quoteMap.get(key);
    if (q && Number.isFinite(Number(q.price)) && Number(q.price) > 0) return q;
  }
  return null;
}

// marketState.getCurrentMarketStates() 返回 { businessDate, time, markets: { CN, HK } }；
// 这里统一拆成按市场取值的 { CN, HK }。直接读 states.CN 会永远拿到 undefined，
// 使「当日已开盘」判定恒为 false、实时行情链路完全不触发（INC：0.9.6.22 常见指数不实时）。
function addDaysIso(isoDate, offset) {
  const [y, m, d] = String(isoDate).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + offset));
  return dt.toISOString().slice(0, 10);
}

function formatShortCnDate(isoDate) {
  const [, m, d] = String(isoDate).split('-').map(Number);
  return `${m}月${d}日`;
}

function isWeekendIso(isoDate) {
  const [y, m, d] = String(isoDate).split('-').map(Number);
  const day = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return day === 0 || day === 6;
}

function formatHolidayMarketSummary(label, marketData) {
  if (!marketData) return null;
  if (marketData.calendarMissing && !marketData.events.length) {
    return `${label} 日历待更新`;
  }
  if (!marketData.events.length) return null;
  const parts = [];
  for (const ev of marketData.events.slice(0, 2)) {
    if (ev.kind === 'closed_range') {
      const dateText = ev.startDate === ev.endDate
        ? formatShortCnDate(ev.startDate)
        : `${formatShortCnDate(ev.startDate)}至${formatShortCnDate(ev.endDate)}`;
      parts.push(`${dateText}休市${ev.reopenDate ? `，${formatShortCnDate(ev.reopenDate)}开市` : ''}`);
    } else if (ev.kind === 'half_day') {
      parts.push(`${formatShortCnDate(ev.date)}半日市`);
    }
  }
  if (marketData.calendarMissing) parts.push('部分日历待更新');
  return parts.length ? `${label} ${parts.join('，')}` : null;
}

async function buildUpcomingHolidayNotice({
  today = CoreDate.todayInZone('Asia/Shanghai'),
  days = 14,
  getMarketStateFn = marketState.getMarketState,
} = {}) {
  const safeDays = Math.min(Math.max(Number(days) || 14, 1), 45);
  const dates = [];
  for (let i = 0; i < safeDays; i += 1) dates.push(addDaysIso(today, i));
  const checkMarket = async (market) => {
    const rawDays = [];
    let calendarMissing = false;
    for (const date of dates) {
      let state = null;
      try {
        state = await getMarketStateFn({ market, businessDate: date, time: '10:00' });
      } catch (_) {
        state = null;
      }
      const status = state && state.status ? state.status : 'unknown';
      const sessionType = state && state.sessionType ? state.sessionType : null;
      const weekend = isWeekendIso(date);
      if (status === 'unknown' && !weekend) calendarMissing = true;
      rawDays.push({ date, status, sessionType, weekend, closeTime: (state && state.closeTime) || null });
    }
    const events = [];
    let i = 0;
    while (i < rawDays.length) {
      const cur = rawDays[i];
      if (cur.status === 'closed' && !cur.weekend) {
        let endIdx = i;
        // 连续假期跨周末合并为同一段
        while (endIdx + 1 < rawDays.length && rawDays[endIdx + 1].status === 'closed') {
          endIdx += 1;
        }
        // 恢复开市日必须拥有连续完整的日历证据；遇到 unknown 立即终止，严禁跳过缺失日推断开市（F-04）。
        let reopenDate = null;
        for (let r = endIdx + 1; r < rawDays.length; r += 1) {
          if (rawDays[r].status === 'unknown') break;
          if (rawDays[r].status === 'open') {
            reopenDate = rawDays[r].date;
            break;
          }
        }
        events.push({
          kind: 'closed_range',
          startDate: cur.date,
          endDate: rawDays[endIdx].date,
          reopenDate,
        });
        i = endIdx + 1;
        continue;
      }
      if (cur.status === 'open' && cur.sessionType === 'half_day') {
        events.push({
          kind: 'half_day',
          date: cur.date,
          closeTime: cur.closeTime || (market === 'HK' ? '12:10' : null),
        });
      }
      i += 1;
    }
    const label = market === 'HK' ? '港股' : 'A 股';
    const data = { market, label, calendarMissing, events };
    data.summary = formatHolidayMarketSummary(label, data);
    return data;
  };
  const [cn, hk] = await Promise.all([checkMarket('CN'), checkMarket('HK')]);
  const hasNotice = Boolean(cn.summary || hk.summary);
  const schedule = [];
  for (const m of [cn, hk]) {
    for (const ev of m.events) {
      schedule.push({ market: m.market, label: m.label, ...ev });
    }
  }
  return {
    today,
    windowDays: safeDays,
    hasNotice,
    cn,
    hk,
    schedule,
  };
}

function normalizeMarketStates(raw) {
  const markets = raw && raw.markets && typeof raw.markets === 'object' ? raw.markets : (raw || {});
  return {
    CN: markets.CN || { status: 'unknown' },
    HK: markets.HK || { status: 'unknown' },
  };
}

async function getSafeMarketStates() {
  try {
    return normalizeMarketStates(await marketState.getCurrentMarketStates());
  } catch (_) {
    return { CN: { status: 'unknown' }, HK: { status: 'unknown' } };
  }
}

// 休市（含周末、次日凌晨日终入库前）只读缓存表里的最后成功报价，零外采。
async function readCachedIndexQuotes(metaList) {
  const codes = metaList.map(m => m.tencentCode).filter(Boolean);
  if (!codes.length) return new Map();
  try {
    return await marketDatasets.readRealtimeQuotes({ codes, cacheOnly: true });
  } catch (_) {
    return new Map();
  }
}

function latestCachedQuoteText(quoteMap) {
  let latest = null;
  for (const quote of quoteMap.values()) {
    const text = quoteDateTimeText(quote && quote.quote_time);
    if (text && (!latest || text > latest)) latest = text;
  }
  return latest;
}

function cloneIndexOverviewItem(item) {
  if (!item) return item;
  const periods = item.periods ? { ...item.periods } : item.periods;
  if (periods && periods['1d']) periods['1d'] = { ...periods['1d'] };
  return { ...item, periods };
}

async function getHistoryVersion() {
  let revFailed = false;
  let yieldFailed = false;
  const [wm, yieldWm, revResult] = await Promise.all([
    marketStrategyRepository.readIndicesWatermark(STORAGE_CODES),
    typeof marketStrategyRepository.readChina10yYieldWatermark === 'function'
      ? marketStrategyRepository.readChina10yYieldWatermark().catch(() => { yieldFailed = true; return null; })
      : Promise.resolve(null),
    datasetRevisionRepository.readRevisions([
      DATASET_REVISION_KEYS.COMMON_INDICES_HISTORY,
      DATASET_REVISION_KEYS.COMMON_INDICES_CN10Y,
    ]).catch(() => { revFailed = true; return null; }),
  ]);
  // F-05：修订号或关键水位不可验证时返回 null，禁止写入/复用可能错配的公共缓存。
  if (revFailed || yieldFailed || !revResult || !revResult.map) return null;
  const revMap = revResult.map;
  const hRev = revMap.get(DATASET_REVISION_KEYS.COMMON_INDICES_HISTORY)?.revision || 0;
  const yRev = revMap.get(DATASET_REVISION_KEYS.COMMON_INDICES_CN10Y)?.revision || 0;
  return [
    INDICES_CATALOG_VERSION,
    `hr:${hRev}`,
    `yr:${yRev}`,
    wm ? `${wm.latest_date || 'none'}|${wm.latest_ingested || 'none'}` : 'empty',
    yieldWm ? `y:${yieldWm.latest_date || 'none'}|${yieldWm.latest_ingested || 'none'}` : 'y:empty',
  ].join('|');
}

async function loadHistoricalOverviewBase() {
  return requestTiming.measure('indicesHistoryBase', () => publicReadCache.getOrBuild({
    namespace: INDICES_HISTORY_NS,
    key: 'all',
    readVersion: getHistoryVersion,
    build: async () => {
      const [rows, yieldRows] = await Promise.all([
        marketStrategyRepository.readAllIndicesHistory(STORAGE_CODES),
        typeof marketStrategyRepository.readChina10yYieldHistory === 'function'
          ? marketStrategyRepository.readChina10yYieldHistory().catch(() => [])
          : Promise.resolve([]),
      ]);
      const byStorage = new Map();
      for (const row of rows) {
        if (!byStorage.has(row.index_code)) byStorage.set(row.index_code, []);
        byStorage.get(row.index_code).push({
          date: row.date,
          close: row.close,
          pe: row.pe,
          pb: row.pb,
        });
      }
      if (Array.isArray(yieldRows) && yieldRows.length) {
        byStorage.set('CN10Y', yieldRows.map(row => ({
          date: row.date,
          close: row.close,
          pe: null,
          pb: null,
        })));
      }
      const indices = MARKET_OVERVIEW_ITEMS.map(meta => buildIndexOverviewItem(meta, byStorage.get(meta.storageCode) || []));
      return { byStorage, indices };
    },
  }));
}

function buildCnHolidaySignature(calendar) {
  if (!calendar || typeof calendar !== 'object') return 'missing';
  const years = calendar.years && typeof calendar.years === 'object' ? calendar.years : {};
  const yearKeys = Object.keys(years).sort();
  const payload = yearKeys.map(y => `${y}:${Array.isArray(years[y]) ? years[y].slice().sort().join(',') : 'invalid'}`).join(';');
  const digest = crypto.createHash('sha1').update(payload).digest('hex').slice(0, 12);
  return `${calendar.updatedAt || 'none'}:${yearKeys.length}:${digest}`;
}

async function getCalendarVersion(options = {}) {
  const today = options.today || CoreDate.todayInZone('Asia/Shanghai', options.now || new Date());
  const readHolidays = options.loadHolidaysFn || loadHolidays;
  const readHkWm = options.readHkCalendarWatermarkFn
    || ((start, end) => marketStateRepository.readHkCalendarWatermark(start, end));
  let cnSig = 'error';
  try {
    cnSig = buildCnHolidaySignature(readHolidays());
  } catch (_) {
    cnSig = 'error';
  }
  let hkSig = 'unverified';
  try {
    const res = await readHkWm(today, addDaysIso(today, 45));
    const row = res && res.rows && res.rows[0] ? res.rows[0] : null;
    hkSig = row
      ? `${row.cnt || 0}:${row.open_cnt || 0}:${row.half_cnt || 0}:${row.latest_ingested || 'none'}`
      : 'empty';
    // F-04：日历水位变化时同步失效进程内 marketState 缓存，确保 ETag 与实际响应数据来自同一份日历。
    if (_lastKnownHkCalendarSig !== null && _lastKnownHkCalendarSig !== hkSig) {
      if (typeof marketState.invalidateMarketStateCache === 'function') {
        marketState.invalidateMarketStateCache({ market: 'HK' });
      }
    }
    _lastKnownHkCalendarSig = hkSig;
  } catch (_) {
    hkSig = 'unverified';
  }
  return {
    today,
    cnSig,
    hkSig,
    verified: cnSig !== 'error' && hkSig !== 'unverified',
    token: `d:${today}|cn:${cnSig}|hk:${hkSig}`,
  };
}

async function getWatermarkVersion(options = {}) {
  let quoteRevFailed = false;
  const [base, states, quoteRevResult, calVer] = await Promise.all([
    getHistoryVersion(),
    getSafeMarketStates(),
    datasetRevisionRepository.readRevisions([DATASET_REVISION_KEYS.COMMON_INDICES_QUOTES])
      .catch(() => { quoteRevFailed = true; return null; }),
    getCalendarVersion(options),
  ]);
  const unverified = !base || quoteRevFailed || !quoteRevResult || !quoteRevResult.map || !calVer.verified;
  const prefix = unverified ? `unverified:${Date.now()}:${Math.random().toString(36).slice(2, 8)}|` : '';
  const safeBase = base || `${INDICES_CATALOG_VERSION}|hr:unknown|yr:unknown`;
  const qRev = quoteRevResult && quoteRevResult.map
    ? (quoteRevResult.map.get(DATASET_REVISION_KEYS.COMMON_INDICES_QUOTES)?.revision || 0)
    : 0;
  const cnOpen = isMarketOpenedToday(states.CN);
  const hkOpen = isMarketOpenedToday(states.HK);
  const cachedMap = await readCachedIndexQuotes(MARKET_INDICES);
  const cachedAt = latestCachedQuoteText(cachedMap) || 'none';
  if (!cnOpen && !hkOpen) {
    // 休市版本纳入业务日期、A/H 休市日历指纹与缓存最后报价时间：跨零点或改日历立即失效 ETag（F-04）。
    return `${prefix}${safeBase}|${calVer.token}|qr:${qRev}|closed|q:${cachedAt}`;
  }
  // 2026-12-28 Item 03：响应验证前先判定 15 分钟共享实时报价是否到期，不再用每分钟桶无条件击穿 ETag。
  const ttlMs = getIndexRealtimeTtlMs();
  let expired = false;
  for (const meta of MARKET_INDICES) {
    const st = states[meta.market];
    if (!isMarketOpenedToday(st) || !meta.tencentCode) continue;
    const quote = pickQuoteForIndex(cachedMap, meta);
    const fetchedMs = quote && quote.fetched_at ? new Date(quote.fetched_at).getTime() : NaN;
    if (!quote || !Number.isFinite(fetchedMs) || (Date.now() - fetchedMs) >= ttlMs) {
      expired = true;
      break;
    }
  }
  // 若实时缓存已到期，给出到期桶驱动一次受控刷新，未到期时在同一修订号与报价时间下稳定返回 304
  const expiryToken = expired ? `exp:${Math.floor(Date.now() / 5000)}` : 'fresh';
  return `${prefix}${safeBase}|${calVer.token}|rt|cn:${cnOpen ? 1 : 0}|hk:${hkOpen ? 1 : 0}|qr:${qRev}|q:${cachedAt}|${expiryToken}|${_lastManualRefreshAt}`;
}

async function getIndicesOverview(options = {}) {
  const forceRefresh = options.forceRefresh === true;
  // 先核对一次日历水位：即便未先经过 getWatermarkVersion()，也能同步失效进程内旧港股日历缓存（F-04）。
  await getCalendarVersion().catch(() => null);
  const [{ value: histBase }, states] = await Promise.all([
    loadHistoricalOverviewBase(),
    getSafeMarketStates(),
  ]);
  const byStorage = histBase.byStorage;
  const indices = histBase.indices.map(cloneIndexOverviewItem);

  // 休市市场：历史库尚未落最近交易日收盘时（周末/凌晨日终任务前），用缓存中更晚的收盘报价补位，零外采。
  const closedMetaIdx = [];
  for (let i = 0; i < MARKET_OVERVIEW_ITEMS.length; i++) {
    if (!isMarketOpenedToday(states[MARKET_OVERVIEW_ITEMS[i].market]) && MARKET_OVERVIEW_ITEMS[i].tencentCode) closedMetaIdx.push(i);
  }
  if (closedMetaIdx.length) {
    const cached = await readCachedIndexQuotes(closedMetaIdx.map(i => MARKET_OVERVIEW_ITEMS[i]));
    for (const i of closedMetaIdx) {
      const meta = MARKET_OVERVIEW_ITEMS[i];
      const item = indices[i];
      const quote = pickQuoteForIndex(cached, meta);
      const qDate = quote ? quoteDateCN(quote.quote_time) : null;
      const bizDate = states[meta.market] && states[meta.market].businessDate;
      if (!qDate || !item.latestDate || qDate <= item.latestDate || (bizDate && qDate > bizDate)) continue;
      const history = (byStorage.get(meta.storageCode) || []).concat([{ date: qDate, close: Number(quote.price), pe: null, pb: null }]);
      const rebuilt = buildIndexOverviewItem(meta, history);
      rebuilt.historyLatestDate = item.latestDate;
      rebuilt.closeSource = 'quote_cache';
      rebuilt.closeQuoteTime = formatDateTimeCN(quote.quote_time);
      indices[i] = rebuilt;
    }
  }

  // 仅对“当日已开盘且历史库尚未落当日收盘”的指数走 15 分钟共享实时缓存（未开盘/已落收盘/无实时源的国债收益率零外采）
  const realtimeMetaList = [];
  for (let i = 0; i < MARKET_OVERVIEW_ITEMS.length; i++) {
    const meta = MARKET_OVERVIEW_ITEMS[i];
    const item = indices[i];
    const st = states[meta.market];
    if (!isMarketOpenedToday(st)) continue;
    const bizDate = st.businessDate || null;
    if (bizDate && item.latestDate && item.latestDate >= bizDate && !forceRefresh) continue;
    if (meta.tencentCode) realtimeMetaList.push(meta);
  }

  let quoteMap = new Map();
  if (realtimeMetaList.length > 0) {
    try {
      const codes = realtimeMetaList.map(m => m.tencentCode);
      quoteMap = await marketDatasets.readRealtimeQuotes({
        codes,
        ttlMs: getIndexRealtimeTtlMs(),
        force: forceRefresh,
      });
    } catch (_) {
      quoteMap = new Map();
    }
  }

  let latestRealtimeTime = null;
  let hasRealtime = false;
  for (let i = 0; i < MARKET_OVERVIEW_ITEMS.length; i++) {
    const meta = MARKET_OVERVIEW_ITEMS[i];
    const item = indices[i];
    const st = states[meta.market];
    const marketOpen = isMarketOpenedToday(st);
    const bizDate = st && st.businessDate ? st.businessDate : null;
    const quote = marketOpen && meta.tencentCode ? pickQuoteForIndex(quoteMap, meta) : null;
    const qDate = quote ? quoteDateCN(quote.quote_time) : null;
    const validTodayQuote = !!(quote && (!bizDate || !qDate || qDate === bizDate));

    if (validTodayQuote) {
      const displayTime = formatDateTimeCN(quote.quote_time);
      const pct = Number.isFinite(Number(quote.change))
        ? Number(quote.change)
        : (item.latestClose > 0 ? Number((((quote.price / item.latestClose) - 1) * 100).toFixed(2)) : null);
      hasRealtime = true;
      if (displayTime && (!latestRealtimeTime || displayTime > latestRealtimeTime)) {
        latestRealtimeTime = displayTime;
      }
      item.isRealtime = true;
      item.displayClose = Number(quote.price);
      item.displayTime = displayTime;
      item.quoteTime = quote.quote_time || null;
      item.realtime = {
        price: Number(quote.price),
        pct,
        quoteTime: quote.quote_time || null,
        displayTime,
        source: quote.source || 'tencent',
        marketOpen: true,
      };
      if (item.periods && item.periods['1d']) {
        item.periods['1d'] = {
          ...item.periods['1d'],
          historyPct: item.periods['1d'].pct,
          pct,
          isRealtime: true,
          quoteTime: quote.quote_time || null,
          displayTime,
        };
      }
    } else {
      item.isRealtime = false;
      item.displayClose = item.latestClose;
      item.displayTime = item.latestDate || null;
      item.quoteTime = null;
      item.realtime = null;
      if (item.periods && item.periods['1d']) {
        item.periods['1d'] = {
          ...item.periods['1d'],
          isRealtime: false,
          displayTime: item.latestDate || null,
        };
      }
    }
  }

  const latestDates = indices.map(i => i.latestDate).filter(Boolean).sort();
  const asOfDate = latestDates.at(-1) || null;
  const cooldownMs = Math.max(0, MANUAL_REFRESH_COOLDOWN_MS - (Date.now() - _lastManualRefreshAt));
  const upcomingHolidays = await buildUpcomingHolidayNotice().catch(() => null);
  return {
    asOfDate,
    hasRealtime,
    lastDataTime: hasRealtime ? latestRealtimeTime : asOfDate,
    realtimeTtlMinutes: Math.round(getIndexRealtimeTtlMs() / 60000),
    marketOpen: isMarketOpenedToday(states.CN) || isMarketOpenedToday(states.HK),
    refreshCooldownRemainingSec: Math.ceil(cooldownMs / 1000),
    upcomingHolidays,
    indices,
  };
}

async function refreshIndicesRealtime() {
  const states = await getSafeMarketStates();
  const anyOpen = isMarketOpenedToday(states.CN) || isMarketOpenedToday(states.HK);
  if (!anyOpen) {
    const overview = await getIndicesOverview({ forceRefresh: false });
    return {
      ok: true,
      refreshed: false,
      reason: 'market_closed',
      message: '当前市场未开盘，沿用前一交易日收盘数据',
      overview,
    };
  }
  const now = Date.now();
  const elapsed = now - _lastManualRefreshAt;
  if (_lastManualRefreshAt > 0 && elapsed < MANUAL_REFRESH_COOLDOWN_MS) {
    const remainingSec = Math.ceil((MANUAL_REFRESH_COOLDOWN_MS - elapsed) / 1000);
    const overview = await getIndicesOverview({ forceRefresh: false });
    return {
      ok: true,
      refreshed: false,
      cooldown: true,
      remainingSec,
      message: `刚刚已刷新，请 ${remainingSec} 秒后再试`,
      overview,
    };
  }
  _lastManualRefreshAt = now;
  await publishDatasetInvalidation([DATASET_REVISION_KEYS.COMMON_INDICES_QUOTES]).catch(() => {});
  const overview = await getIndicesOverview({ forceRefresh: true });
  return {
    ok: true,
    refreshed: true,
    message: overview.hasRealtime ? '已刷新最新实时行情' : '暂未获取到当日实时行情，已保留最近收盘数据',
    overview,
  };
}

function resetRefreshCooldownForTest() {
  _lastManualRefreshAt = 0;
  _lastKnownHkCalendarSig = null;
  publicReadCache.invalidateNamespace(INDICES_HISTORY_NS);
  publicReadCache.invalidateNamespace(INDICES_SINGLE_NS);
}

async function getIndexHistory(code) {
  const meta = findMarketIndex(code);
  if (!meta) return null;
  const { value } = await publicReadCache.getOrBuild({
    namespace: INDICES_SINGLE_NS,
    key: meta.storageCode,
    readVersion: getHistoryVersion,
    build: async () => {
      const rows = meta.assetKind === 'sovereign_yield'
        ? await marketStrategyRepository.readChina10yYieldHistory()
        : await marketStrategyRepository.readIndexFullHistory(meta.storageCode);
      return {
        index: {
          indexCode: meta.indexCode,
          storageCode: meta.storageCode,
          name: meta.name,
          market: meta.market,
          launchDate: meta.launchDate,
          assetKind: meta.assetKind || 'index',
          unit: meta.unit || '',
          hasValuation: meta.hasValuation !== false,
        },
        history: rows.map(r => ({
          date: r.date,
          close: r.close == null ? null : Number(r.close),
          pe: r.pe == null ? null : Number(r.pe),
          pb: r.pb == null ? null : Number(r.pb),
        })),
      };
    },
  });
  return value;
}

module.exports = {
  getHistoryVersion,
  getCalendarVersion,
  getWatermarkVersion,
  getIndicesOverview,
  refreshIndicesRealtime,
  getIndexHistory,
  buildUpcomingHolidayNotice,
  isMarketOpenedToday,
  normalizeMarketStates,
  formatDateTimeCN,
  resetRefreshCooldownForTest,
  DEFAULT_INDEX_REALTIME_TTL_MS,
};

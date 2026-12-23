// 打新日历 Presenter（批次4：View／Presenter 分离）。
// 职责：持有市场/历史标签与响应序号状态、决定何时取数、何时把结果交给 View。
// 边界：本文件不直接操作 DOM（静态门禁按 role=presenter、allowDom=false 校验），
//       需要改界面时只调用 View 暴露的入口（window.ipoPaint*）；View 不取数，只渲染并上报用户操作。

// 标签、请求和内容共用同一状态；请求序号防止旧响应（含同市场分页）覆盖新选择。
var ipoHistoryType = 'stock';
var ipoHistoryRequestId = 0;
var ipoHistoryOffset = 0;
var ipoCalendarMarket = 'CN';
var ipoCalendarRequestId = 0;
// 日报建议流独立领号（与历史/日历两条流互不作废），防旧日报覆盖新选择。
var ipoAdviceRequestId = 0;
// #299：当前登录用户已订阅的 A 股新股上市提醒证券 ID 集合。
var ipoReminderIds = new Set();
var ipoLastCalendarPayload = null;
var ipoLastHistoryState = null;

async function ipoLoadListingReminders() {
  if (typeof username !== 'string' || !username) {
    ipoReminderIds = new Set();
    return ipoReminderIds;
  }
  try {
    var r = await window.siteApi.get('/api/ipo/listing-reminders', { cache: 'no-store' });
    if (r && r.ok && r.payload && Array.isArray(r.payload.instrumentIds)) {
      ipoReminderIds = new Set(r.payload.instrumentIds.map(String));
    }
  } catch (e) { /* 未登录或读取失败时保持空集合，不阻塞日历渲染 */ }
  return ipoReminderIds;
}

function ipoIsListingReminderSubscribed(instrumentId) {
  return instrumentId != null && ipoReminderIds.has(String(instrumentId));
}

async function ipoToggleListingReminder(instrumentId, subscribedFlag) {
  var id = String(instrumentId || '').trim();
  if (!/^\d+$/.test(id)) return false;
  if (typeof username !== 'string' || !username) {
    if (typeof showToast === 'function') showToast('请先登录后再开启上市提醒');
    return false;
  }
  var nextSubscribed = !(subscribedFlag === true || subscribedFlag === '1' || subscribedFlag === 1 || subscribedFlag === 'true');
  try {
    var r = await window.siteApi.post('/api/ipo/listing-reminders/' + encodeURIComponent(id), { subscribed: nextSubscribed });
    if (!r || !r.ok) {
      if (typeof showToast === 'function') showToast((r && r.payload && r.payload.error) || '设置提醒失败，请稍后重试');
      return false;
    }
    if (r.payload && r.payload.subscribed) ipoReminderIds.add(id);
    else ipoReminderIds.delete(id);
    if (ipoLastCalendarPayload && typeof window.ipoPaintCalendarResult === 'function') {
      window.ipoPaintCalendarResult(ipoLastCalendarPayload);
    }
    if (ipoLastHistoryState && typeof window.ipoPaintHistoryResult === 'function') {
      window.ipoPaintHistoryResult(ipoLastHistoryState.type, ipoLastHistoryState.data, ipoLastHistoryState.offset, ipoLastHistoryState.pageSize, true, ipoLastHistoryState.scrollLeft);
    }
    if (typeof showToast === 'function') {
      showToast(nextSubscribed ? '已订阅上市提醒（上市前夜与开盘前站内通知）' : '已取消上市提醒');
    }
    return true;
  } catch (e) {
    if (typeof showToast === 'function') showToast('设置提醒失败，请稍后重试');
    return false;
  }
}

// 主入口
async function loadIpo() {
  var seq = (ipoAdviceRequestId = (ipoAdviceRequestId || 0) + 1);
  var initialMarket = ipoCalendarMarket;
  var initialCalendar = ipoSwitchMarket(initialMarket);
  ipoLoadHistory(ipoHistoryType);
  // #299：提醒订阅集合与日历/历史/日报并行读取，不阻塞首屏渲染，也不破坏并发切换请求序。
  ipoLoadListingReminders().then(function () {
    if (ipoAdviceRequestId !== seq || !ipoReminderIds.size) return;
    if (ipoLastCalendarPayload && typeof window.ipoPaintCalendarResult === 'function') {
      window.ipoPaintCalendarResult(ipoLastCalendarPayload);
    }
    if (ipoLastHistoryState && typeof window.ipoPaintHistoryResult === 'function') {
      window.ipoPaintHistoryResult(ipoLastHistoryState.type, ipoLastHistoryState.data, ipoLastHistoryState.offset, ipoLastHistoryState.pageSize, true, ipoLastHistoryState.scrollLeft);
    }
  });
  try {
    var rr = await window.siteApi.get('/api/ipo/report');
    if (ipoAdviceRequestId !== seq) return;
    if (!rr.ok) throw new Error('日报接口返回 ' + rr.status);
    var rep = rr.payload;
    var cal;
    if (initialMarket === 'CN') {
      cal = await initialCalendar;
      if (ipoAdviceRequestId !== seq) return;
      if (!cal) throw new Error('日历读取失败');
    } else {
      var rc = await window.siteApi.get('/api/ipo/calendar?days=90&market=CN');
      if (ipoAdviceRequestId !== seq) return;
      if (!rc.ok) throw new Error('日历接口返回 ' + rc.status);
      cal = rc.payload;
    }
    window.ipoPaintAdviceResult(rep, cal);
  } catch (e) {
    if (ipoAdviceRequestId !== seq) return;
    window.ipoPaintAdviceError();
  }
}

async function ipoSwitchMarket(market) {
  ipoCalendarMarket = market;
  var seq = (ipoCalendarRequestId = (ipoCalendarRequestId || 0) + 1);
  window.ipoPaintCalendarLoading(market);
  try {
    var r = await window.siteApi.get('/api/ipo/calendar?days=90&market=' + encodeURIComponent(market));
    if (ipoCalendarRequestId !== seq) return r.ok ? r.payload : undefined;
    if (!r.ok) throw new Error('日历接口返回 ' + r.status);
    var d = r.payload;
    ipoLastCalendarPayload = d;
    window.ipoPaintCalendarResult(d);
    return d;
  } catch (e) {
    if (ipoCalendarRequestId !== seq) return;
    window.ipoPaintCalendarError(e);
  }
}

// ========== 打新历史（集思录式列表） ==========
async function ipoLoadHistory(type) {
  return ipoLoadHistoryPage(type, 0, '1');
}

function ipoRefreshHistory() {
  return ipoLoadHistoryPage(ipoHistoryType, ipoHistoryOffset, 'force');
}

async function ipoLoadHistoryPage(type, offset, refreshQuotes) {
  var silent = refreshQuotes === 'force';
  ipoHistoryType = type;
  var seq = (ipoHistoryRequestId = (ipoHistoryRequestId || 0) + 1);
  var scrollLeft = window.ipoPaintHistoryLoading(type, silent);
  try {
    var pageSize = 200;
    var pageOffset = Math.max(Number(offset) || 0, 0);
    var r = await window.siteApi.get('/api/ipo/history?type=' + type + '&limit=' + pageSize + '&offset=' + pageOffset
      + (type !== 'bond' && refreshQuotes && (pageOffset === 0 || refreshQuotes === 'force') ? '&refresh_quotes=' + refreshQuotes : ''));
    if (ipoHistoryRequestId !== seq) return;
    if (!r.ok) throw new Error('历史接口返回 ' + r.status);
    var d = r.payload;
    if (d.type !== type) throw new Error('历史接口返回的市场与所选市场不一致');
    ipoHistoryOffset = pageOffset;
    ipoLastHistoryState = { type: type, data: d, offset: pageOffset, pageSize: pageSize, scrollLeft: scrollLeft };
    window.ipoPaintHistoryResult(type, d, pageOffset, pageSize, silent, scrollLeft);
  } catch (e) {
    if (ipoHistoryRequestId !== seq) return;
    window.ipoPaintHistoryError(e, silent);
    if (silent && typeof showToast === 'function') showToast('行情刷新失败，保留原数据');
  } finally {
    if (ipoHistoryRequestId === seq) window.ipoPaintHistoryDone();
  }
}

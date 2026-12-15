// 小站概览与运营分析 2.0：纯计算领域层（0 SQL / 0 HTTP / 0 DOM）。
// 负责上海时间切窗、连续区间合并与跨午夜切片、30分钟访问切分、分层、中位数、
// 小样本判定、功能价值气泡四象限、业务/浏览顺序漏斗、流向转移、运营摘要及轨迹折叠。
'use strict';

const CoreDate = require('../../public/shared/core-date');
const Catalog = require('../../public/shared/analytics-catalog');

const TIMEZONE = 'Asia/Shanghai';
const VISIT_IDLE_MS = 30 * 60 * 1000;
const ACTIVE_DURATION_THRESHOLD_MS = 30 * 1000;
const SMALL_SAMPLE_MIN = 10;
const QUADRANT_MIN_FEATURES = 4;

function shanghaiDateOf(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return CoreDate.dateInZone(date, TIMEZONE);
}

function shanghaiDateTimeOf(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return CoreDate.dateTimeInZone(date, TIMEZONE);
}

function shanghaiHourOf(value) {
  const dt = shanghaiDateTimeOf(value);
  if (!dt) return null;
  return Number(dt.slice(11, 13));
}

function shanghaiDayStart(dateStr) {
  const norm = CoreDate.normalizeBusinessDate(String(dateStr || '').slice(0, 10));
  if (!norm) return null;
  return new Date(`${norm}T00:00:00+08:00`);
}

function addDaysShanghai(dateStr, deltaDays) {
  const start = shanghaiDayStart(dateStr);
  if (!start || !Number.isInteger(deltaDays)) return null;
  const moved = new Date(start.getTime() + deltaDays * 86400000);
  return shanghaiDateOf(moved);
}

function daysBetweenShanghai(fromDateStr, toDateStr) {
  const a = shanghaiDayStart(fromDateStr);
  const b = shanghaiDayStart(toDateStr);
  if (!a || !b) return null;
  return Math.round((b.getTime() - a.getTime()) / 86400000);
}

function shanghaiWeekdayOf(dateStr) {
  const start = shanghaiDayStart(dateStr);
  if (!start) return null;
  // +08:00 零点在 UTC 是前一天 16:00，用 UTCDay 计算上海星期会差一天，所以取 +12h 中心点。
  const noon = new Date(start.getTime() + 12 * 3600000);
  return noon.getUTCDay(); // 0=周日..6=周六
}

function resolveWindow(query = {}, now = new Date()) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const safeNow = Number.isFinite(nowDate.getTime()) ? nowDate : new Date();
  const asOfRaw = query.asOf ? new Date(query.asOf) : safeNow;
  if (!Number.isFinite(asOfRaw.getTime())) {
    return { ok: false, error: '统计截止时间格式不合法' };
  }
  const asOf = asOfRaw.getTime() > safeNow.getTime() ? safeNow : asOfRaw;
  const todayStr = shanghaiDateOf(asOf);

  const hasCustom = Boolean(query.from || query.to);
  if (hasCustom) {
    if (!query.from || !query.to) {
      return { ok: false, error: '自定义日期范围必须同时提供起止日期' };
    }
    const fromNorm = CoreDate.normalizeBusinessDate(String(query.from));
    const toNorm = CoreDate.normalizeBusinessDate(String(query.to));
    const start = fromNorm ? shanghaiDayStart(fromNorm) : new Date(query.from);
    let end = null;
    if (toNorm) {
      // 若传入 YYYY-MM-DD，按左闭右开包含该自然日（截止不超过 asOf）
      const dayEnd = new Date(shanghaiDayStart(toNorm).getTime() + 86400000);
      end = dayEnd.getTime() > asOf.getTime() && toNorm >= todayStr ? asOf : dayEnd;
      if (toNorm === todayStr && fromNorm === todayStr) end = asOf;
    } else {
      end = new Date(query.to);
    }
    if (!start || !end || !Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())) {
      return { ok: false, error: '日期格式不合法，应为 YYYY-MM-DD 或带时区时间戳' };
    }
    if (start.getTime() >= end.getTime()) {
      return { ok: false, error: '起始时间必须早于结束时间' };
    }
    const spanMs = end.getTime() - start.getTime();
    if (spanMs > 366 * 86400000) {
      return { ok: false, error: '单次查询区间不能超过 366 天' };
    }
    const fromDate = shanghaiDateOf(start);
    const toInclusiveDate = shanghaiDateOf(new Date(end.getTime() - 1));
    const isSingleToday = fromDate === todayStr && toInclusiveDate === todayStr;
    const compStart = isSingleToday
      ? new Date(start.getTime() - 7 * 86400000)
      : new Date(start.getTime() - spanMs);
    const compEnd = isSingleToday
      ? new Date(end.getTime() - 7 * 86400000)
      : start;
    return {
      ok: true,
      range: 'custom',
      timezone: TIMEZONE,
      from: start,
      to: end,
      start,
      end,
      asOf,
      fromDate,
      toDate: toInclusiveDate,
      isToday: isSingleToday,
      includeInternal: String(query.include_internal || '') === '1',
      comparison: {
        from: compStart,
        to: compEnd,
        label: isSingleToday ? '上周同期同时刻' : '上一等长区间',
      },
    };
  }

  const rawRange = String(query.range || 'today');
  if (rawRange === 'yesterday') {
    const yDate = addDaysShanghai(todayStr, -1);
    const yStart = shanghaiDayStart(yDate);
    const yEnd = shanghaiDayStart(todayStr);
    const prevYDate = addDaysShanghai(yDate, -1);
    return {
      ok: true,
      range: 'yesterday',
      timezone: TIMEZONE,
      from: yStart,
      to: yEnd,
      start: yStart,
      end: yEnd,
      asOf,
      fromDate: yDate,
      toDate: yDate,
      isToday: false,
      includeInternal: String(query.include_internal || '') === '1',
      comparison: {
        from: shanghaiDayStart(prevYDate),
        to: yStart,
        label: '前一日',
      },
    };
  }
  const rangeMap = { today: 1, '7d': 7, '30d': 30, '90d': 90 };
  if (!Object.prototype.hasOwnProperty.call(rangeMap, rawRange)) {
    return { ok: false, error: '不支持的时间范围，请使用 today / yesterday / 7d / 30d / 90d 或指定 from / to' };
  }
  const days = rangeMap[rawRange];
  const fromDate = addDaysShanghai(todayStr, -(days - 1));
  const start = shanghaiDayStart(fromDate);
  const end = asOf;
  const compStart = rawRange === 'today'
    ? new Date(start.getTime() - 7 * 86400000)
    : shanghaiDayStart(addDaysShanghai(fromDate, -days));
  const compEnd = rawRange === 'today'
    ? new Date(end.getTime() - 7 * 86400000)
    : start;
  return {
    ok: true,
    range: rawRange,
    timezone: TIMEZONE,
    from: start,
    to: end,
    start,
    end,
    asOf,
    fromDate,
    toDate: todayStr,
    isToday: rawRange === 'today',
    includeInternal: String(query.include_internal || '') === '1',
    comparison: {
      from: compStart,
      to: compEnd,
      label: rawRange === 'today' ? '上周同期同时刻' : `此前 ${days} 天`,
    },
  };
}

function eventIntervalMs(ev) {
  if (!ev) return null;
  if (ev.started_at && ev.ended_at) {
    const s = new Date(ev.started_at).getTime();
    const e = new Date(ev.ended_at).getTime();
    if (Number.isFinite(s) && Number.isFinite(e) && e > s) {
      return [s, Math.min(e, s + 3600000)];
    }
  }
  if (ev.event_name === 'engagement') {
    const durMs = ev.duration_ms != null
      ? Number(ev.duration_ms)
      : Number(ev.properties && ev.properties.duration_sec) * 1000;
    const endMs = new Date(ev.occurred_at).getTime();
    if (Number.isFinite(durMs) && durMs > 0 && Number.isFinite(endMs)) {
      const bounded = Math.min(durMs, 3600000);
      return [endMs - bounded, endMs];
    }
  }
  return null;
}

function mergeIntervals(intervals) {
  const valid = (intervals || [])
    .filter((item) => Array.isArray(item) && Number.isFinite(item[0]) && Number.isFinite(item[1]) && item[1] > item[0])
    .map((item) => [Number(item[0]), Number(item[1])])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (!valid.length) return { merged: [], totalMs: 0 };
  const merged = [valid[0].slice()];
  for (let i = 1; i < valid.length; i += 1) {
    const cur = valid[i];
    const last = merged[merged.length - 1];
    if (cur[0] <= last[1]) {
      if (cur[1] > last[1]) last[1] = cur[1];
    } else {
      merged.push(cur.slice());
    }
  }
  const totalMs = merged.reduce((sum, item) => sum + (item[1] - item[0]), 0);
  return { merged, totalMs };
}

function sliceIntervalsByShanghaiDay(intervals) {
  const { merged } = mergeIntervals(intervals);
  const byDay = new Map();
  for (const [startMs, endMs] of merged) {
    let cursor = startMs;
    while (cursor < endMs) {
      const bizDate = shanghaiDateOf(new Date(cursor));
      const dayStart = shanghaiDayStart(bizDate).getTime();
      const nextMidnight = dayStart + 86400000;
      const sliceEnd = Math.min(endMs, nextMidnight);
      if (sliceEnd > cursor) {
        byDay.set(bizDate, (byDay.get(bizDate) || 0) + (sliceEnd - cursor));
      }
      cursor = sliceEnd;
    }
  }
  return byDay;
}

function median(numbers) {
  const valid = (numbers || []).map(Number).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (!valid.length) return null;
  const mid = Math.floor(valid.length / 2);
  if (valid.length % 2 === 1) return valid[mid];
  return (valid[mid - 1] + valid[mid]) / 2;
}

function evaluateSampleThreshold(numerator, denominator) {
  const num = Number(numerator) || 0;
  const den = Number(denominator) || 0;
  if (den <= 0) {
    return {
      status: 'no_sample',
      numerator: 0,
      denominator: 0,
      rate: null,
      showTrend: false,
      display: '暂无样本',
    };
  }
  if (den < SMALL_SAMPLE_MIN) {
    return {
      status: 'small_sample',
      numerator: num,
      denominator: den,
      rate: null,
      showTrend: false,
      display: `${num} / ${den} 人`,
    };
  }
  const rate = Number(((num * 100) / den).toFixed(1));
  return {
    status: 'normal',
    numerator: num,
    denominator: den,
    rate,
    showTrend: true,
    display: `${rate.toFixed(1)}%（${num} / ${den} 人）`,
  };
}

function classifyUserSegment(input = {}) {
  const regDate = input.createdAt ? shanghaiDateOf(input.createdAt) : null;
  const asOfDate = input.asOfDate || shanghaiDateOf(new Date());
  const daysSinceReg = regDate && asOfDate ? daysBetweenShanghai(regDate, asOfDate) : null;
  const isNewRegistered = daysSinceReg != null && daysSinceReg >= 0 && daysSinceReg < 7;

  if (input.optedOut || input.coverageInsufficient) {
    return { segment: 'record_insufficient', isNewRegistered, label: Catalog.formatLabel('segments', 'record_insufficient') };
  }
  const d7 = Number(input.activeDays7d || 0);
  const dPrior23 = Number(input.activeDaysPrior23d || 0);
  let segment = 'long_inactive';
  if (d7 >= 5) segment = 'high_freq';
  else if (d7 >= 2) segment = 'steady';
  else if (d7 === 1) segment = 'occasional';
  else if (dPrior23 > 0) segment = 'gradually_silent';
  else if (input.hasCompleteHistorySinceReg && !input.hasAnyActiveSinceReg) segment = 'registered_unused';

  return {
    segment,
    isNewRegistered,
    label: Catalog.formatLabel('segments', segment),
  };
}

function computeFeatureValueQuadrant(featureRows = []) {
  const eligible = (featureRows || []).filter((f) =>
    f && f.coverage === 'complete' && Number(f.users || 0) >= SMALL_SAMPLE_MIN
  );
  if (eligible.length < QUADRANT_MIN_FEATURES) {
    return {
      mode: 'table_only',
      reason: `合格功能（覆盖完整且使用人数 ≥ ${SMALL_SAMPLE_MIN}）不足 ${QUADRANT_MIN_FEATURES} 个，改用排行表展示`,
      eligibleCount: eligible.length,
      medianUsers: null,
      medianPerUserCount: null,
      items: featureRows,
    };
  }
  const userCounts = eligible.map((f) => Number(f.users || 0));
  const perUserCounts = eligible.map((f) => Number(f.perUserCount || 0));
  const uniqueUsers = new Set(userCounts).size;
  const uniquePerUser = new Set(perUserCounts).size;
  if (uniqueUsers <= 1 && uniquePerUser <= 1) {
    return {
      mode: 'table_only',
      reason: '合格功能坐标无差异，改用排行表展示',
      eligibleCount: eligible.length,
      medianUsers: null,
      medianPerUserCount: null,
      items: featureRows,
    };
  }
  const medianUsers = median(userCounts);
  const medianPerUserCount = median(perUserCounts);
  return {
    mode: 'quadrant',
    reason: '',
    eligibleCount: eligible.length,
    medianUsers,
    medianPerUserCount: medianPerUserCount == null ? null : Number(medianPerUserCount.toFixed(2)),
    items: (featureRows || []).map((f) => ({
      ...f,
      eligibleForMedian: f.coverage === 'complete' && Number(f.users || 0) >= SMALL_SAMPLE_MIN,
    })),
  };
}

function isVisitBoundaryEvent(ev) {
  if (!ev) return false;
  if (ev.event_name === 'telemetry_init' || ev.event_name === 'engagement') return false;
  if (ev.event_name === 'feature_result' && ev.result_status === 'delivered') return false;
  return true;
}

function groupVisits(events = [], options = {}) {
  const mergeDevices = options.mergeDevices === true;
  const sorted = (events || []).slice().sort((a, b) => {
    const ta = new Date(a.occurred_at).getTime();
    const tb = new Date(b.occurred_at).getTime();
    if (ta !== tb) return ta - tb;
    return String(a.event_id || '').localeCompare(String(b.event_id || ''));
  });

  const visits = [];
  const unattributed = [];
  const activeBySession = new Map();

  for (const ev of sorted) {
    if (ev.event_name === 'telemetry_init') continue;
    const t = new Date(ev.occurred_at).getTime();
    if (!Number.isFinite(t)) continue;
    if (!ev.session_key) {
      unattributed.push(ev);
      continue;
    }
    const streamKey = mergeDevices ? '__merged__' : `${ev.session_key}|${ev.device_type || 'unknown'}`;
    let visit = activeBySession.get(streamKey);
    const isBoundary = isVisitBoundaryEvent(ev);

    if (!visit || (isBoundary && t - visit.lastBoundaryAt >= VISIT_IDLE_MS)) {
      const startAt = ev.started_at ? new Date(ev.started_at).getTime() : t;
      const safeStart = Number.isFinite(startAt) ? Math.min(startAt, t) : t;
      const startBizDate = shanghaiDateOf(new Date(safeStart));
      visit = {
        visitId: `${ev.session_key}:${visits.length + 1}`,
        sessionKey: ev.session_key,
        deviceType: ev.device_type || 'unknown',
        startAt: new Date(safeStart).toISOString(),
        startMs: safeStart,
        endAt: new Date(t).toISOString(),
        endMs: t,
        lastBoundaryAt: t,
        startBizDate,
        endEstimated: true,
        events: [],
        intervals: [],
        featureIntervals: new Map(),
      };
      visits.push(visit);
      activeBySession.set(streamKey, visit);
    }

    visit.events.push(ev);
    if (t > visit.endMs) {
      visit.endMs = t;
      visit.endAt = new Date(t).toISOString();
    }
    if (isBoundary && t > visit.lastBoundaryAt) {
      visit.lastBoundaryAt = t;
    }
    const iv = eventIntervalMs(ev);
    if (iv) {
      visit.intervals.push(iv);
      const fk = ev.feature_key || Catalog.resolveFeatureForPage(ev.page_key);
      if (fk) {
        if (!visit.featureIntervals.has(fk)) visit.featureIntervals.set(fk, []);
        visit.featureIntervals.get(fk).push(iv);
      }
      if (iv[1] > visit.endMs) {
        visit.endMs = iv[1];
        visit.endAt = new Date(iv[1]).toISOString();
      }
      if (iv[0] < visit.startMs) {
        visit.startMs = iv[0];
        visit.startAt = new Date(iv[0]).toISOString();
        visit.startBizDate = shanghaiDateOf(new Date(iv[0]));
      }
    }
  }

  for (const visit of visits) {
    const whole = mergeIntervals(visit.intervals);
    const spanMs = Math.max(visit.endMs - visit.startMs, 0);
    const effectiveMs = whole.totalMs;
    const featureDurations = [];
    for (const [fk, list] of visit.featureIntervals.entries()) {
      const merged = mergeIntervals(list);
      featureDurations.push({
        featureKey: fk,
        featureLabel: Catalog.formatLabel('features', fk),
        effectiveMs: merged.totalMs,
        effectiveSec: Math.round(merged.totalMs / 1000),
      });
    }
    featureDurations.sort((a, b) => b.effectiveMs - a.effectiveMs);
    visit.spanMs = spanMs;
    visit.effectiveMs = effectiveMs;
    visit.pausedMs = Math.max(spanMs - effectiveMs, 0);
    visit.featureDurations = featureDurations;
    const endBizDate = shanghaiDateOf(new Date(visit.endMs));
    visit.crossMidnight = Boolean(visit.startBizDate && endBizDate && visit.endBizDate !== visit.startBizDate && endBizDate > visit.startBizDate);
    visit.firstFeature = featureDurations[0] ? featureDurations[0].featureKey : (visit.events[0] && (visit.events[0].feature_key || Catalog.resolveFeatureForPage(visit.events[0].page_key))) || '';
    const lastEv = visit.events[visit.events.length - 1];
    visit.lastFeature = (lastEv && (lastEv.feature_key || Catalog.resolveFeatureForPage(lastEv.page_key))) || visit.firstFeature;
    delete visit.intervals;
    delete visit.featureIntervals;
  }

  return { visits, unattributed };
}

function eventMatchesFunnelStep(ev, step) {
  if (!ev || !step || !step.match) return false;
  const m = step.match;
  if (m.eventNames && !m.eventNames.includes(ev.event_name)) return false;
  if (m.pageKeys && !m.pageKeys.includes(ev.page_key)) return false;
  if (m.pagePrefix && !String(ev.page_key || '').startsWith(m.pagePrefix)) return false;
  if (m.actionKeys) {
    const ak = ev.action_key || (ev.event_name === 'filter_apply' ? 'filter_apply' : '');
    if (ak && !m.actionKeys.includes(ak)) {
      // 允许 legacy detail_open / import_result / watchlist_add_success 在无 action_key 时按 eventName 匹配
      if (!(ev.event_name === 'detail_open' || ev.event_name === 'watchlist_add_success' || ev.event_name === 'import_result')) {
        return false;
      }
    }
    if (!ak && ev.event_name === 'feature_action') return false;
    if (!ak && ev.event_name === 'feature_result') return false;
  }
  if (m.requiredEntries && m.requiredEntries.length) {
    if (!ev.entry || !m.requiredEntries.includes(ev.entry)) return false;
  }
  if (m.targetTypes && m.targetTypes.length) {
    const tt = ev.target_type || (ev.module === 'bond' ? 'bond' : ev.module === 'stock' ? 'stock' : '');
    if (!m.targetTypes.includes(tt)) return false;
  }
  if (m.requireSuccess) {
    const ok = ev.result_status === 'success'
      || ev.event_name === 'watchlist_add_success'
      || ev.event_name === 'register_success'
      || (ev.event_name === 'import_result' && ev.properties && ev.properties.result === 'success');
    if (!ok) return false;
  }
  if (m.requireDelivered && ev.result_status !== 'delivered') return false;
  return true;
}

function isStepFailureEvent(ev, step) {
  if (!ev || !step || !step.match) return false;
  if (ev.result_status !== 'failure' && !(ev.event_name === 'import_result' && ev.properties && ev.properties.result === 'failure')) {
    return false;
  }
  const ak = ev.action_key || '';
  if (step.match.actionKeys && ak && step.match.actionKeys.includes(ak)) return true;
  if (ev.event_name === 'import_result' && step.key && step.key.includes('import')) return true;
  return false;
}

function computeFunnel(events = [], funnelDef, options = {}) {
  if (!funnelDef || !Array.isArray(funnelDef.steps) || !funnelDef.steps.length) {
    return { error: '未知转化流程' };
  }
  const asOfMs = options.asOf ? new Date(options.asOf).getTime() : Date.now();
  const byUser = new Map();
  for (const ev of (events || [])) {
    const uk = ev.user_key;
    if (!uk) continue;
    if (!byUser.has(uk)) byUser.set(uk, []);
    byUser.get(uk).push(ev);
  }

  const stepSets = funnelDef.steps.map(() => new Set());
  const failedUsers = new Set();
  const retriedSucceededUsers = new Set();
  const fullDurationsMs = [];
  let unattributedCount = 0;

  for (const [uk, userEvents] of byUser.entries()) {
    const sorted = userEvents.slice().sort((a, b) => {
      const ta = new Date(a.occurred_at).getTime();
      const tb = new Date(b.occurred_at).getTime();
      return ta - tb || String(a.event_id || '').localeCompare(String(b.event_id || ''));
    });

    const visits = funnelDef.windowMode === 'same_visit' ? groupVisits(sorted).visits : [{ events: sorted }];
    let bestDepth = -1;
    let userEarliestCompleteMs = null;
    let userSawFailure = false;

    for (const ev of sorted) {
      if (isStepFailureEvent(ev, funnelDef.steps[funnelDef.steps.length - 1])
        || (funnelDef.steps[1] && isStepFailureEvent(ev, funnelDef.steps[1]))) {
        userSawFailure = true;
      }
    }

    for (const visit of visits) {
      const list = visit.events || [];
      for (let i = 0; i < list.length; i += 1) {
        const startEv = list[i];
        if (!eventMatchesFunnelStep(startEv, funnelDef.steps[0])) continue;
        const startTime = new Date(startEv.occurred_at).getTime();
        if (startTime > asOfMs) continue;
        if (bestDepth < 0) bestDepth = 0;

        let curTime = startTime;
        let flowRef = startEv.flow_ref_hash || '';
        let depthReached = 0;

        for (let stepIdx = 1; stepIdx < funnelDef.steps.length; stepIdx += 1) {
          const step = funnelDef.steps[stepIdx];
          let matchedEv = null;
          for (let j = i + 1; j < list.length; j += 1) {
            const cand = list[j];
            const candTime = new Date(cand.occurred_at).getTime();
            if (candTime <= curTime || candTime > asOfMs) continue;
            if (candTime - startTime > (funnelDef.maxSpanMs || 86400000)) break;
            if (!eventMatchesFunnelStep(cand, step)) continue;
            if (funnelDef.requireFlowRefOnLink && stepIdx >= 2) {
              const candRef = cand.flow_ref_hash || '';
              if (!flowRef && !candRef) {
                unattributedCount += 1;
                continue;
              }
              if (flowRef && candRef && flowRef !== candRef) continue;
              if (!flowRef && candRef) flowRef = candRef;
            } else if (stepIdx === 1 && !flowRef && cand.flow_ref_hash) {
              flowRef = cand.flow_ref_hash;
            }
            matchedEv = cand;
            break;
          }
          if (!matchedEv) break;
          curTime = new Date(matchedEv.occurred_at).getTime();
          depthReached = stepIdx;
        }

        if (depthReached > bestDepth) bestDepth = depthReached;
        if (depthReached === funnelDef.steps.length - 1) {
          const dur = curTime - startTime;
          if (userEarliestCompleteMs == null || dur < userEarliestCompleteMs) {
            userEarliestCompleteMs = dur;
          }
        }
      }
    }

    if (bestDepth >= 0) {
      for (let s = 0; s <= bestDepth; s += 1) stepSets[s].add(uk);
      if (bestDepth === funnelDef.steps.length - 1 && userEarliestCompleteMs != null) {
        fullDurationsMs.push(userEarliestCompleteMs);
        if (userSawFailure) retriedSucceededUsers.add(uk);
      } else if (userSawFailure) {
        failedUsers.add(uk);
      }
    } else if (userSawFailure) {
      failedUsers.add(uk);
    }
  }

  const startCount = stepSets[0].size;
  const endCount = stepSets[stepSets.length - 1].size;
  const steps = funnelDef.steps.map((step, idx) => {
    const count = stepSets[idx].size;
    const prevCount = idx === 0 ? count : stepSets[idx - 1].size;
    const stepCheck = idx === 0 ? evaluateSampleThreshold(count, count) : evaluateSampleThreshold(count, prevCount);
    const totalCheck = evaluateSampleThreshold(count, startCount);
    return {
      key: step.key,
      label: step.label,
      users: count,
      notYetContinued: idx === 0 ? 0 : Math.max(prevCount - count, 0),
      stepRate: idx === 0 ? (count > 0 ? 100 : null) : stepCheck.rate,
      stepRateDisplay: idx === 0 ? (count > 0 ? '100.0%' : '暂无样本') : stepCheck.display,
      totalRate: idx === 0 ? (count > 0 ? 100 : null) : totalCheck.rate,
      totalRateDisplay: idx === 0 ? (count > 0 ? '100.0%' : '暂无样本') : totalCheck.display,
      smallSample: totalCheck.status === 'small_sample',
    };
  });

  const overall = evaluateSampleThreshold(endCount, startCount);
  const medianDurationMs = median(fullDurationsMs);

  return {
    key: funnelDef.key,
    label: funnelDef.label,
    evidenceType: funnelDef.evidenceType,
    windowMode: funnelDef.windowMode,
    note: funnelDef.note,
    startUsers: startCount,
    completedUsers: endCount,
    notYetContinuedUsers: Math.max(startCount - endCount, 0),
    retriedSucceededUsers: retriedSucceededUsers.size,
    failedNotSucceededUsers: failedUsers.size,
    unattributedCount,
    totalRate: overall.rate,
    totalRateDisplay: overall.display,
    smallSample: overall.status === 'small_sample',
    medianDurationSec: medianDurationMs == null ? null : Math.round(medianDurationMs / 1000),
    steps,
  };
}

function computeFlowTransitions(events = [], maxEdges = 12) {
  const byUser = new Map();
  for (const ev of (events || [])) {
    if (!ev || !ev.user_key || !ev.session_key) continue;
    if (ev.event_name === 'telemetry_init' || ev.event_name === 'engagement') continue;
    if (ev.event_name === 'feature_result' && ev.result_status === 'delivered') continue;
    if (!byUser.has(ev.user_key)) byUser.set(ev.user_key, []);
    byUser.get(ev.user_key).push(ev);
  }

  const edges = new Map();
  for (const [uk, userEvents] of byUser.entries()) {
    const { visits } = groupVisits(userEvents);
    for (const visit of visits) {
      let prevFeature = '';
      for (const ev of visit.events) {
        const fk = ev.feature_key || Catalog.resolveFeatureForPage(ev.page_key);
        if (!fk) continue;
        if (!prevFeature) {
          prevFeature = fk;
          continue;
        }
        if (fk === prevFeature) continue; // 合并连续同功能
        const edgeKey = `${prevFeature}->${fk}`;
        let edge = edges.get(edgeKey);
        if (!edge) {
          edge = {
            from: prevFeature,
            fromLabel: Catalog.formatLabel('features', prevFeature),
            to: fk,
            toLabel: Catalog.formatLabel('features', fk),
            transitions: 0,
            users: new Set(),
          };
          edges.set(edgeKey, edge);
        }
        edge.transitions += 1;
        edge.users.add(uk);
        prevFeature = fk;
      }
    }
  }

  const all = Array.from(edges.values())
    .map((e) => ({
      from: e.from,
      fromLabel: e.fromLabel,
      to: e.to,
      toLabel: e.toLabel,
      transitions: e.transitions,
      users: e.users.size,
    }))
    .sort((a, b) => b.transitions - a.transitions || b.users - a.users);

  if (all.length <= maxEdges) {
    return { edges: all, otherTransitions: 0, otherUsers: 0, totalEdges: all.length };
  }
  const head = all.slice(0, maxEdges);
  const tail = all.slice(maxEdges);
  return {
    edges: head,
    otherTransitions: tail.reduce((s, e) => s + e.transitions, 0),
    otherUsers: tail.reduce((s, e) => s + e.users, 0),
    totalEdges: all.length,
  };
}

function collapseJourneyEvents(events = []) {
  const out = [];
  const collapsibleNames = new Set(['filter_apply', 'feature_action']);
  const nonCollapsibleActions = new Set(['article_read_30s', 'course_homework_submit', 'holdings_review_submit', 'holdings_review_deliver']);

  for (const ev of (events || [])) {
    if (!ev) continue;
    const isResult = ev.event_name === 'feature_result' || ev.event_name === 'register_success'
      || ev.event_name === 'watchlist_add_success' || ev.event_name === 'import_result' || ev.result_status === 'failure';
    const ak = ev.action_key || '';
    const canCollapse = !isResult && collapsibleNames.has(ev.event_name) && !nonCollapsibleActions.has(ak);
    const prev = out[out.length - 1];
    if (canCollapse && prev && prev.canCollapse && prev.event_name === ev.event_name && prev.action_key === ak && prev.page_key === ev.page_key) {
      prev.collapsedCount += 1;
      prev.endAt = ev.occurred_at;
      prev.collapsedItems.push(ev);
    } else {
      out.push({
        ...ev,
        canCollapse,
        collapsedCount: 1,
        endAt: ev.occurred_at,
        collapsedItems: [ev],
      });
    }
  }
  return out;
}

function buildOperationsSummary(ctx = {}) {
  const items = [];
  const active = Number(ctx.activeToday || 0);
  const prevActive = ctx.activeComparison == null ? null : Number(ctx.activeComparison);
  const timeLabel = ctx.timeLabel || '截至当前';
  if (prevActive != null && prevActive >= SMALL_SAMPLE_MIN && active >= SMALL_SAMPLE_MIN) {
    const diff = active - prevActive;
    const deltaText = diff === 0 ? '与上周同期持平' : diff > 0 ? `比上周同期多 ${diff} 人` : `比上周同期少 ${Math.abs(diff)} 人`;
    items.push({
      text: `${timeLabel}，${active} 人有效使用，${deltaText}。`,
      filter: { tab: 'activity' },
    });
  } else {
    items.push({
      text: `${timeLabel}，${active} 人有效使用。`,
      filter: { tab: 'activity' },
    });
  }
  if (ctx.topFeature && Number(ctx.topFeature.users || 0) > 0) {
    items.push({
      text: `使用最多的是「${ctx.topFeature.featureLabel}」，已有 ${ctx.topFeature.users} 人使用。`,
      filter: { tab: 'features', feature: ctx.topFeature.featureKey },
    });
  }
  if (Number(ctx.newUsersToday || 0) > 0) {
    items.push({
      text: `今日新增注册 ${ctx.newUsersToday} 人，其中 ${Number(ctx.newUsersActiveToday || 0)} 人已产生有效使用。`,
      filter: { tab: 'people', segment: 'new_registered' },
    });
  }
  if (ctx.topFailure && Number(ctx.topFailure.failureCount || 0) > 0) {
    items.push({
      text: `${ctx.topFailure.featureLabel}失败 ${ctx.topFailure.failureCount} 次，涉及 ${ctx.topFailure.affectedUsers} 人${ctx.topFailure.stillFailingUsers != null ? `（截至目前仍有 ${ctx.topFailure.stillFailingUsers} 人未成功）` : ''}。`,
      filter: { tab: 'funnels', feature: ctx.topFailure.featureKey },
    });
  }
  return items;
}

module.exports = {
  TIMEZONE,
  VISIT_IDLE_MS,
  ACTIVE_DURATION_THRESHOLD_MS,
  SMALL_SAMPLE_MIN,
  QUADRANT_MIN_FEATURES,
  shanghaiDateOf,
  shanghaiDateTimeOf,
  shanghaiHourOf,
  shanghaiDayStart,
  addDaysShanghai,
  daysBetweenShanghai,
  shanghaiWeekdayOf,
  resolveWindow,
  eventIntervalMs,
  mergeIntervals,
  sliceIntervalsByShanghaiDay,
  median,
  evaluateSampleThreshold,
  classifyUserSegment,
  computeFeatureValueQuadrant,
  isVisitBoundaryEvent,
  groupVisits,
  computeFunnel,
  computeFlowTransitions,
  collapseJourneyEvents,
  buildOperationsSummary,
};

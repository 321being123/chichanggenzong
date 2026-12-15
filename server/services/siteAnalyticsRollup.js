const Catalog = require('../../public/shared/analytics-catalog');
const Domain = require('../domain/analyticsV2');
const rollupRepo = require('../repositories/siteAnalyticsRollupRepository');

const METRIC_VERSION = 2;
const DEFAULT_BATCH_LIMIT = 2000;
const MAX_BATCHES_PER_RUN = 10;

function resolveEventFeature(ev) {
  if (ev && ev.feature_key && Object.prototype.hasOwnProperty.call(Catalog.FEATURES, ev.feature_key)) {
    return ev.feature_key;
  }
  const pg = Catalog.resolvePageKey(ev && ev.page_key, { clientVersion: 2 });
  if (pg.ok && pg.featureKey) return pg.featureKey;
  const act = Catalog.resolveAction(ev && ev.action_key);
  if (act && act.featureKey) return act.featureKey;
  return 'home';
}

function resolveOverrideActorClass(ev, overrides = []) {
  if (!overrides || !overrides.length) return String(ev.actor_class || 'external');
  const occMs = new Date(ev.occurred_at).getTime();
  for (const ov of overrides) {
    const fromMs = new Date(ov.valid_from).getTime();
    const toMs = ov.valid_to ? new Date(ov.valid_to).getTime() : Infinity;
    if (Number.isFinite(occMs) && occMs >= fromMs && occMs <= toMs) {
      return String(ov.actor_class || ev.actor_class || 'external');
    }
  }
  return String(ev.actor_class || 'external');
}

function subjectIdentityOfEvent(ev) {
  if (ev && ev.user_key) {
    return {
      subjectKeyVersion: Number(ev.subject_key_version || 1),
      userKey: String(ev.user_key),
      isVisitor: false,
      visitorKey: ev.visitor_key ? String(ev.visitor_key) : null,
    };
  }
  if (ev && ev.visitor_key) {
    return {
      subjectKeyVersion: 0,
      userKey: `visitor:${String(ev.visitor_key)}`,
      isVisitor: true,
      visitorKey: String(ev.visitor_key),
    };
  }
  return null;
}

function affectedDatesOfEvent(ev) {
  const dates = new Set();
  const occDate = Domain.shanghaiDateOf(ev.occurred_at);
  if (occDate) dates.add(occDate);
  const interval = Domain.eventIntervalMs(ev);
  if (interval) {
    const sliced = Domain.sliceIntervalsByShanghaiDay([interval]);
    for (const bizDate of sliced.keys()) {
      dates.add(bizDate);
    }
  }
  return Array.from(dates);
}

function isFailureEvent(ev) {
  if (!ev) return false;
  if (ev.result_status === 'failure') return true;
  if (ev.event_name === 'import_result' && ev.properties && ev.properties.result === 'failure') return true;
  return false;
}

function resolveCohortTags(events) {
  let membershipAtDay = 'unknown';
  let learnerAtDay = 'unknown';
  for (const ev of events) {
    if (ev.cohort_membership_at_event === 'member' || ev.cohort_membership_at_event === 'non_member') {
      membershipAtDay = ev.cohort_membership_at_event;
    }
    if (ev.cohort_learner_at_event === 'learner' || ev.cohort_learner_at_event === 'non_learner') {
      learnerAtDay = ev.cohort_learner_at_event;
    }
  }
  return { membershipAtDay, learnerAtDay };
}

function computeSubjectDayMetricsForScope({ bizDate, events, trafficScope, watermarkReceivedAt }) {
  const scoped = events.filter((ev) => {
    if (ev.env_class && ev.env_class !== 'prod') return false;
    if (trafficScope === 'exclude_internal') {
      return ev.effectiveActorClass !== 'internal_staff' && ev.effectiveActorClass !== 'internal_list';
    }
    return true;
  });

  if (!scoped.length) return [];

  // 划分 30 分钟访问，跨日访问只记在访问开始日
  const grouped = Domain.groupVisits(scoped);
  const visits = Array.isArray(grouped && grouped.visits) ? grouped.visits : [];
  const visitStartsSite = new Set();
  const visitStartsByFeature = new Map();
  for (const v of visits) {
    const startBiz = v.startBizDate || Domain.shanghaiDateOf(v.startAt);
    if (startBiz !== bizDate) continue;
    visitStartsSite.add(v.visitId);
    const seenFeatures = new Set(v.events.map(resolveEventFeature));
    for (const fk of seenFeatures) {
      if (!visitStartsByFeature.has(fk)) visitStartsByFeature.set(fk, new Set());
      visitStartsByFeature.get(fk).add(v.visitId);
    }
  }

  // 分拆到当日的连续区间
  const allIntervals = scoped.map(Domain.eventIntervalMs).filter(Boolean);
  const siteSliced = Domain.sliceIntervalsByShanghaiDay(allIntervals);
  const dayEvents = scoped.filter((ev) => Domain.shanghaiDateOf(ev.occurred_at) === bizDate);

  // 收集当日所有涉及的功能键（包含仅有跨越午夜时长的功能）
  const featuresOnDay = new Set();
  const intervalsByFeature = new Map();
  const eventsByFeature = new Map();

  for (const ev of scoped) {
    const fk = resolveEventFeature(ev);
    const iv = Domain.eventIntervalMs(ev);
    const onDay = Domain.shanghaiDateOf(ev.occurred_at) === bizDate;
    let overlapsDay = false;
    if (iv) {
      const sliced = Domain.sliceIntervalsByShanghaiDay([iv]);
      if ((sliced.get(bizDate) || 0) > 0) overlapsDay = true;
    }
    if (!onDay && !overlapsDay) continue;

    featuresOnDay.add(fk);
    if (iv) {
      if (!intervalsByFeature.has(fk)) intervalsByFeature.set(fk, []);
      intervalsByFeature.get(fk).push(iv);
    }
    if (onDay) {
      if (!eventsByFeature.has(fk)) eventsByFeature.set(fk, []);
      eventsByFeature.get(fk).push(ev);
    }
  }

  if (!featuresOnDay.size && !dayEvents.length && !(siteSliced.get(bizDate) || 0)) {
    return [];
  }

  const { membershipAtDay, learnerAtDay } = resolveCohortTags(dayEvents.length ? dayEvents : scoped);
  const buildAggregateRow = (featureKey, evList, intervalList, visitCount) => {
    const slicedMs = Domain.sliceIntervalsByShanghaiDay(intervalList).get(bizDate) || 0;
    let pageViewCount = 0;
    let actionCount = 0;
    let successCount = 0;
    let failureCount = 0;
    let firstEventAt = null;
    let lastEventAt = null;
    let firstFeatureUseAt = null;

    for (const ev of evList) {
      if (ev.event_name === 'page_view') pageViewCount += 1;
      const effectiveAct = Catalog.isEffectiveActiveEvent(ev.event_name, ev.action_key, ev.result_status);
      if (effectiveAct) {
        actionCount += 1;
        if (!firstFeatureUseAt) firstFeatureUseAt = ev.occurred_at;
      }
      if (Catalog.isKeySuccessEvent(ev.event_name, ev.action_key, ev.result_status, ev.properties)) {
        successCount += 1;
      }
      if (isFailureEvent(ev)) failureCount += 1;
      if (!firstEventAt) firstEventAt = ev.occurred_at;
      lastEventAt = ev.occurred_at;
    }

    if (!evList.length && slicedMs <= 0) return null;
    const isEffectiveActive = slicedMs >= Domain.ACTIVE_DURATION_THRESHOLD_MS || actionCount > 0;
    const isVisited = evList.length > 0 || slicedMs > 0;
    if (isEffectiveActive && !firstFeatureUseAt && firstEventAt) {
      firstFeatureUseAt = firstEventAt;
    }

    return {
      featureKey,
      trafficScope,
      eventCount: evList.length,
      actionCount,
      visitStarts: visitCount,
      pageViewCount,
      effectiveMs: slicedMs,
      isVisited,
      isEffectiveActive,
      isKeyCompleted: successCount > 0,
      successCount,
      failureCount,
      firstEventAt,
      lastEventAt,
      firstFeatureUseAt,
      membershipAtDay,
      learnerAtDay,
      coverageStatus: 'complete',
      watermarkReceivedAt,
    };
  };

  const rows = [];
  const siteRow = buildAggregateRow(
    Catalog.WHO_SITE_FEATURE_KEY,
    dayEvents,
    allIntervals,
    visitStartsSite.size
  );
  if (siteRow) rows.push(siteRow);

  for (const fk of featuresOnDay) {
    const fRow = buildAggregateRow(
      fk,
      eventsByFeature.get(fk) || [],
      intervalsByFeature.get(fk) || [],
      visitStartsByFeature.get(fk) ? visitStartsByFeature.get(fk).size : 0
    );
    if (fRow) rows.push(fRow);
  }
  return rows;
}

async function computeSubjectDayAllScopes({ bizDate, subject, watermarkReceivedAt }) {
  const dayStart = Domain.shanghaiDayStart(bizDate);
  if (!dayStart) return [];
  // 前置留出 40 分钟窗口以准确判断当日首事件是否属于跨午夜旧访问（30 分钟边界）
  const windowStart = new Date(dayStart.getTime() - 40 * 60 * 1000);
  const windowEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000 + 2 * 60 * 60 * 1000);

  const rawEvents = subject.isVisitor
    ? await rollupRepo.readEventsForVisitorSubjectWindow({
      visitorKey: subject.visitorKey,
      windowStart,
      windowEnd,
    })
    : await rollupRepo.readEventsForUserSubjectWindow({
      subjectKeyVersion: subject.subjectKeyVersion,
      userKey: subject.userKey,
      windowStart,
      windowEnd,
    });

  if (!rawEvents.length) return [];

  const overrides = (!subject.isVisitor && subject.subjectKeyVersion >= 1)
    ? await rollupRepo.readOverridesForSubject(subject.subjectKeyVersion, subject.userKey)
    : [];

  const enriched = rawEvents.map((ev) => ({
    ...ev,
    effectiveActorClass: resolveOverrideActorClass(ev, overrides),
  }));

  const exclRows = computeSubjectDayMetricsForScope({
    bizDate,
    events: enriched,
    trafficScope: 'exclude_internal',
    watermarkReceivedAt,
  });
  const inclRows = computeSubjectDayMetricsForScope({
    bizDate,
    events: enriched,
    trafficScope: 'include_internal',
    watermarkReceivedAt,
  });
  return [...exclRows, ...inclRows];
}

async function runAnalyticsRollup(options = {}) {
  const batchLimit = Math.min(Math.max(Number(options.batchLimit) || DEFAULT_BATCH_LIMIT, 1), 5000);
  await rollupRepo.markRollupRunStart(METRIC_VERSION);

  let state = await rollupRepo.readRollupState(METRIC_VERSION);
  let cursorReceivedAt = state && state.cursor_received_at ? state.cursor_received_at : null;
  let cursorEventId = state && state.cursor_event_id ? String(state.cursor_event_id) : '';
  const pendingFromState = Array.isArray(state && state.pending_recompute_keys)
    ? state.pending_recompute_keys
    : [];

  let totalProcessed = 0;
  const affectedMap = new Map();
  const coverageByDate = new Map();

  for (const item of pendingFromState) {
    if (!item || !item.bizDate || !item.userKey) continue;
    const mapKey = `${item.bizDate}|${item.subjectKeyVersion}|${item.userKey}`;
    affectedMap.set(mapKey, {
      bizDate: item.bizDate,
      subject: {
        subjectKeyVersion: Number(item.subjectKeyVersion),
        userKey: String(item.userKey),
        isVisitor: Number(item.subjectKeyVersion) === 0,
        visitorKey: Number(item.subjectKeyVersion) === 0 ? String(item.userKey).replace(/^visitor:/, '') : null,
      },
    });
  }

  let latestReceivedAt = cursorReceivedAt;
  let latestEventId = cursorEventId;

  try {
    for (let round = 0; round < MAX_BATCHES_PER_RUN; round += 1) {
      const batch = await rollupRepo.readEventsBatch({
        afterReceivedAt: latestReceivedAt,
        afterEventId: latestEventId,
        limit: batchLimit,
      });
      if (!batch.length) break;

      for (const ev of batch) {
        totalProcessed += 1;
        latestReceivedAt = ev.received_at;
        latestEventId = ev.event_id;

        const subject = subjectIdentityOfEvent(ev);
        if (!subject) continue;
        if (ev.env_class && ev.env_class !== 'prod') continue;

        const dates = affectedDatesOfEvent(ev);
        for (const bizDate of dates) {
          const mapKey = `${bizDate}|${subject.subjectKeyVersion}|${subject.userKey}`;
          affectedMap.set(mapKey, { bizDate, subject });

          const existingCov = coverageByDate.get(bizDate);
          if (!existingCov) {
            coverageByDate.set(bizDate, {
              bizDate,
              earliestReceivedAt: ev.received_at,
              latestReceivedAt: ev.received_at,
            });
          } else {
            if (new Date(ev.received_at) < new Date(existingCov.earliestReceivedAt)) {
              existingCov.earliestReceivedAt = ev.received_at;
            }
            if (new Date(ev.received_at) > new Date(existingCov.latestReceivedAt)) {
              existingCov.latestReceivedAt = ev.received_at;
            }
          }
        }
      }

      if (batch.length < batchLimit) break;
    }

    if (!affectedMap.size && totalProcessed === 0) {
      await rollupRepo.commitRollupTransaction({
        metricVersion: METRIC_VERSION,
        prepared: [],
        coverageList: [],
        successState: {
          cursorReceivedAt: latestReceivedAt,
          cursorEventId: latestEventId,
          publishedReceivedAt: latestReceivedAt,
          publishedEventId: latestEventId,
          pendingRecomputeKeys: [],
        },
      });
      return {
        ok: true,
        processedEvents: 0,
        affectedKeys: 0,
        writtenRows: 0,
        publishedThrough: latestReceivedAt ? new Date(latestReceivedAt).toISOString() : null,
      };
    }

    // 在独立只读计算完成后再进入单事务原子替换，确保异常失败时保留上一份完整快照
    const prepared = [];
    for (const entry of affectedMap.values()) {
      const rows = await computeSubjectDayAllScopes({
        bizDate: entry.bizDate,
        subject: entry.subject,
        watermarkReceivedAt: latestReceivedAt,
      });
      prepared.push({ ...entry, rows });
    }

    const { writtenRows } = await rollupRepo.commitRollupTransaction({
      metricVersion: METRIC_VERSION,
      prepared,
      coverageList: Array.from(coverageByDate.values()),
      successState: {
        cursorReceivedAt: latestReceivedAt,
        cursorEventId: latestEventId,
        publishedReceivedAt: latestReceivedAt,
        publishedEventId: latestEventId,
        pendingRecomputeKeys: [],
      },
    });

    if (writtenRows > 0) {
      try { require('./siteAnalytics').invalidateAnalyticsCache(); } catch (_) {}
    }

    return {
      ok: true,
      processedEvents: totalProcessed,
      affectedKeys: prepared.length,
      writtenRows,
      publishedThrough: latestReceivedAt ? new Date(latestReceivedAt).toISOString() : null,
    };
  } catch (err) {
    await rollupRepo.markRollupError(METRIC_VERSION, err && err.message ? err.message : '汇总失败').catch(() => {});
    throw err;
  }
}

async function recomputeSubjectDays({ subjectKeyVersion, userKey, bizDates = null }) {
  const ver = Number(subjectKeyVersion);
  const key = String(userKey || '');
  if (!key || !Number.isFinite(ver)) return { ok: false, updatedRows: 0 };

  const targetDates = Array.isArray(bizDates) && bizDates.length
    ? Array.from(new Set(bizDates.map((d) => String(d).slice(0, 10)).filter(Boolean)))
    : await rollupRepo.readAffectedDatesForSubject(ver, key);

  if (!targetDates.length) return { ok: true, dates: 0, updatedRows: 0 };

  const subject = {
    subjectKeyVersion: ver,
    userKey: key,
    isVisitor: ver === 0,
    visitorKey: ver === 0 ? key.replace(/^visitor:/, '') : null,
  };
  const state = await rollupRepo.readRollupState(METRIC_VERSION);
  const watermarkReceivedAt = state && state.published_received_at ? state.published_received_at : new Date();

  const prepared = [];
  for (const bizDate of targetDates) {
    const rows = await computeSubjectDayAllScopes({
      bizDate,
      subject,
      watermarkReceivedAt,
    });
    prepared.push({ bizDate, subject, rows });
  }

  const { writtenRows: updatedRows } = await rollupRepo.commitRollupTransaction({
    metricVersion: METRIC_VERSION,
    prepared,
    coverageList: [],
    successState: null,
  });

  return { ok: true, dates: targetDates.length, updatedRows };
}

module.exports = {
  METRIC_VERSION,
  resolveEventFeature,
  computeSubjectDayMetricsForScope,
  runAnalyticsRollup,
  recomputeSubjectDays,
};

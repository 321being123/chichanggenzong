const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Catalog = require('../../public/shared/analytics-catalog');
const Domain = require('../domain/analyticsV2');
const accessControl = require('./accessControl');
const siteAnalytics = require('./siteAnalytics');
const siteAnalyticsRollup = require('./siteAnalyticsRollup');
const repo = require('../repositories/siteAnalyticsV2Repository');
const { auditEvent } = require('../db');

const METRIC_VERSION = 2;
const VALID_SEGMENTS = new Set([
  'new_registered', 'high_freq', 'steady', 'occasional',
  'gradually_silent', 'registered_unused', 'long_inactive', 'record_insufficient',
]);
const VALID_MEMBERSHIP = new Set(['all', 'member', 'non_member']);
const VALID_LEARNER = new Set(['all', 'learner', 'non_learner']);
const QUERY_TOKEN_TTL_MS = 15 * 60 * 1000;

function querySecret() {
  const base = process.env.SITE_ANALYTICS_KEY_SECRET || process.env.SESSION_SECRET || 'site-analytics-query-dev-secret';
  return crypto.createHash('sha256').update(`analytics-v2-query:${base}`).digest();
}

function signQueryToken(payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', querySecret()).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verifyQueryToken(token, actorUsername) {
  const raw = String(token || '').trim();
  const parts = raw.split('.');
  if (parts.length !== 2) return { ok: false, error: '查询凭据格式无效' };
  const [body, sig] = parts;
  const expected = crypto.createHmac('sha256', querySecret()).update(body).digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, error: '查询凭据签名无效' };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, error: '查询凭据内容无效' };
  }
  if (!parsed || parsed.a !== actorUsername) {
    return { ok: false, error: '查询凭据与当前操作账号不匹配' };
  }
  if (!Number.isFinite(parsed.exp) || Date.now() > parsed.exp) {
    return { ok: false, error: '当前查询快照凭据已过期，请刷新列表后重试' };
  }
  return { ok: true, payload: parsed };
}

function encryptSubjectRef({ subjectId, subjectKeyVersion, userKey, actorUsername }) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', querySecret(), iv);
  const plain = JSON.stringify({
    sid: subjectId,
    sv: Number(subjectKeyVersion),
    uk: String(userKey),
    a: String(actorUsername),
    iat: Date.now(),
  });
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64url');
}

function decryptSubjectRef(ref, actorUsername) {
  try {
    const raw = Buffer.from(String(ref || ''), 'base64url');
    if (raw.length < 29) return { ok: false, error: '轨迹目标标识无效' };
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const enc = raw.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', querySecret(), iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(plain);
    if (!parsed || parsed.a !== actorUsername || !parsed.uk) {
      return { ok: false, error: '轨迹目标标识与当前账号不匹配' };
    }
    return { ok: true, target: parsed };
  } catch {
    return { ok: false, error: '轨迹目标标识无效或已过期' };
  }
}

function hasPerm(actor, code) {
  return Boolean(actor && accessControl.hasPermission(actor, code));
}

function canViewPersonalJourney(actor) {
  return Boolean(
    actor &&
    accessControl.isOwnerActor(actor) &&
    accessControl.hasPermission(actor, 'analytics.journey_read') &&
    accessControl.hasPermission(actor, 'analytics.read')
  );
}

function normalizeCohortFilter(raw, validSet, fallback = 'all') {
  const val = String(raw == null || raw === '' ? fallback : raw).trim();
  if (val === 'ordinary') return 'non_member';
  if (!validSet.has(val)) return null;
  return val;
}

function parseV2Filters(query = {}, actor = null, options = {}) {
  const win = Domain.resolveWindow(query, options.now || new Date());
  if (!win.ok) {
    return { ok: false, status: 400, code: 'INVALID_WINDOW', error: win.error };
  }

  const feature = String(query.feature || 'all').trim();
  if (feature !== 'all' && !Object.prototype.hasOwnProperty.call(Catalog.FEATURES, feature)) {
    return { ok: false, status: 400, code: 'INVALID_FEATURE', error: `不支持的功能筛选标识：${feature}` };
  }

  const segment = String(query.segment || 'all').trim();
  if (segment !== 'all' && !VALID_SEGMENTS.has(segment)) {
    return { ok: false, status: 400, code: 'INVALID_SEGMENT', error: `不支持的分层口径：${segment}` };
  }

  const membership = normalizeCohortFilter(query.membership, VALID_MEMBERSHIP, 'all');
  if (!membership) {
    return { ok: false, status: 400, code: 'INVALID_COHORT', error: '不支持的社群身份筛选值' };
  }
  if (membership !== 'all' && !hasPerm(actor, 'access.manage')) {
    return { ok: false, status: 403, code: 'PERMISSION_DENIED', error: '需要权限分配权限方可按社群身份筛选或查看构成' };
  }

  const learner = normalizeCohortFilter(query.learner, VALID_LEARNER, 'all');
  if (!learner) {
    return { ok: false, status: 400, code: 'INVALID_COHORT', error: '不支持的课程学员筛选值' };
  }
  if (learner !== 'all' && !hasPerm(actor, 'course.admin_all')) {
    return { ok: false, status: 403, code: 'PERMISSION_DENIED', error: '需要课程全部管理权限方可按学员身份筛选或查看构成' };
  }

  if (query.cohortAt && query.cohortAt !== 'server_default') {
    return { ok: false, status: 400, code: 'UNSUPPORTED_COHORT_OVERRIDE', error: '入组口径由服务端按报表定义固定确定，不支持外部修改' };
  }

  const includeInternal = Boolean(win.includeInternal);
  const trafficScope = includeInternal ? 'include_internal' : 'exclude_internal';

  return {
    ok: true,
    window: win,
    feature: feature === 'all' ? null : feature,
    featureRaw: feature,
    segment,
    membership,
    learner,
    includeInternal,
    trafficScope,
    allowMembershipBreakdown: hasPerm(actor, 'access.manage'),
    allowLearnerBreakdown: hasPerm(actor, 'course.admin_all'),
  };
}

function buildCoverageSummary(coverageDays = [], bounds = {}, rollupState = null) {
  const hasGap = coverageDays.some((d) => d.coverage_status === 'gap');
  const hasPurged = coverageDays.some((d) => d.coverage_status === 'purged');
  let status = 'complete';
  if (!coverageDays.length) status = 'no_data';
  else if (hasGap) status = 'gap';
  else if (hasPurged) status = 'purged';

  return {
    status,
    statusLabel: Catalog.formatLabel('coverage', status, status === 'gap' ? '存在缺口' : status === 'purged' ? '明细已清理' : '数据完整'),
    availableFrom: bounds.earliest_date || null,
    availableTo: bounds.latest_date || null,
    hasGap,
    hasPurged,
    rollupPublishedThrough: rollupState && rollupState.published_received_at
      ? new Date(rollupState.published_received_at).toISOString()
      : null,
    rollupLastRunAt: rollupState && rollupState.last_run_at
      ? new Date(rollupState.last_run_at).toISOString()
      : null,
    rollupLastError: rollupState && rollupState.last_error ? rollupState.last_error : '',
    days: coverageDays.map((d) => ({
      bizDate: d.biz_date,
      status: d.coverage_status,
      reason: d.reason || '',
    })),
  };
}

function filterDailyByCohorts(rows, { membership, learner }) {
  return rows.filter((r) => {
    if (membership !== 'all') {
      if (membership === 'member' && r.membership_at_day !== 'member') return false;
      if (membership === 'non_member' && r.membership_at_day !== 'non_member') return false;
    }
    if (learner !== 'all') {
      if (learner === 'learner' && r.learner_at_day !== 'learner') return false;
      if (learner === 'non_learner' && r.learner_at_day !== 'non_learner') return false;
    }
    return true;
  });
}

function summarizeDailySubjects(rows, windowStartDate, windowEndDate) {
  const byRegistered = new Map();
  const byVisitor = new Map();
  let totalPageViews = 0;
  let totalSuccess = 0;

  for (const r of rows) {
    totalPageViews += Number(r.page_view_count || 0);
    totalSuccess += Number(r.success_count || 0);
    const idKey = `${r.subject_key_version}:${r.user_key}`;
    const targetMap = Number(r.subject_key_version) >= 1 ? byRegistered : byVisitor;
    if (!targetMap.has(idKey)) {
      targetMap.set(idKey, {
        subjectKeyVersion: Number(r.subject_key_version),
        userKey: r.user_key,
        effectiveMs: 0,
        activeDays: new Set(),
        visitedDays: new Set(),
        completedDays: 0,
        actionCount: 0,
        successCount: 0,
        failureCount: 0,
        lastActiveDate: null,
      });
    }
    const item = targetMap.get(idKey);
    item.effectiveMs += Number(r.effective_ms || 0);
    item.actionCount += Number(r.action_count || 0);
    item.successCount += Number(r.success_count || 0);
    item.failureCount += Number(r.failure_count || 0);
    if (r.is_visited) item.visitedDays.add(r.biz_date);
    if (r.is_effective_active) {
      item.activeDays.add(r.biz_date);
      if (!item.lastActiveDate || r.biz_date > item.lastActiveDate) {
        item.lastActiveDate = r.biz_date;
      }
    }
    if (r.is_key_completed) item.completedDays += 1;
  }

  const registeredActive = Array.from(byRegistered.values()).filter((s) => s.activeDays.size > 0);
  const durationsSec = registeredActive.map((s) => Math.round(s.effectiveMs / 1000));
  const totalDur = durationsSec.reduce((a, b) => a + b, 0);
  const avgSec = durationsSec.length ? Math.round(totalDur / durationsSec.length) : 0;
  const medianSec = Domain.median(durationsSec);

  return {
    registeredUsersVisited: byRegistered.size,
    registeredUsersActive: registeredActive.length,
    visitorUv: byRegistered.size + byVisitor.size,
    totalPageViews,
    keyCompletionUsers: Array.from(byRegistered.values()).filter((s) => s.completedDays > 0).length,
    totalSuccess,
    avgDurationSec: avgSec,
    medianDurationSec: medianSec != null ? Math.round(medianSec) : 0,
    registeredMap: byRegistered,
  };
}

function readChangelogEntries() {
  try {
    const file = path.join(__dirname, '../../public/changelog.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(raw)) return raw;
    if (raw && Array.isArray(raw.releases)) return raw.releases;
    return [];
  } catch {
    return [];
  }
}

async function getActivityDashboard(query = {}, actor = null) {
  const parsed = parseV2Filters(query, actor);
  if (!parsed.ok) return parsed;
  const { window: win, feature, segment, membership, learner, includeInternal, trafficScope } = parsed;

  const compFromDate = Domain.shanghaiDateOf(win.comparison.from);
  const compToDate = Domain.shanghaiDateOf(new Date(win.comparison.to.getTime() - 1));
  const cacheKey = `v2:activity:${win.rangeKey}:${win.fromDate}:${win.toDate}:${feature || 'all'}:${segment}:${membership}:${learner}:${trafficScope}:${parsed.allowMembershipBreakdown ? 1 : 0}`;

  return siteAnalytics.cacheGet(cacheKey, 60000, async () => {
    const segHorizonFrom = Domain.addDaysShanghai(win.toDate, -29);

    const [
      rollupState,
      coverageBounds,
      coverageDays,
      currentDailyRaw,
      compDailyRaw,
      newRegistrations,
      compRegistrations,
      recent5m,
      hourlyRows,
      topFailures,
      horizonRows,
    ] = await Promise.all([
      repo.readRollupStatus(METRIC_VERSION),
      repo.readCoverageBounds(METRIC_VERSION),
      repo.readCoverageDays(win.fromDate, win.toDate, METRIC_VERSION),
      repo.readUserDailyFeatureRows({
        fromDate: win.fromDate,
        toDate: win.toDate,
        trafficScope,
        featureKey: feature || Catalog.WHO_SITE_FEATURE_KEY,
        metricVersion: METRIC_VERSION,
      }),
      repo.readUserDailyFeatureRows({
        fromDate: compFromDate,
        toDate: compToDate,
        trafficScope,
        featureKey: feature || Catalog.WHO_SITE_FEATURE_KEY,
        metricVersion: METRIC_VERSION,
      }),
      repo.readNewRegistrations({ startAt: win.start, endAt: win.end }),
      repo.readNewRegistrations({ startAt: win.comparison.from, endAt: win.comparison.to }),
      repo.readRecent5mVisitors({ asOf: win.asOf, includeInternal }),
      repo.readHourlyDistribution({ startAt: win.start, endAt: win.end, includeInternal }),
      repo.readTopFailures({ startAt: win.start, endAt: win.end, includeInternal, limit: 3 }),
      repo.readRegisteredUserDailyAllHorizon({
        fromDate: segHorizonFrom,
        toDate: win.toDate,
        trafficScope,
        metricVersion: METRIC_VERSION,
      }),
    ]);

    const currentDaily = filterDailyByCohorts(currentDailyRaw, { membership, learner });
    const compDaily = filterDailyByCohorts(compDailyRaw, { membership, learner });

    const curSummary = summarizeDailySubjects(currentDaily, win.fromDate, win.toDate);
    const prevSummary = summarizeDailySubjects(compDaily, compFromDate, compToDate);

    // 按日期折线
    const dayMap = new Map();
    for (const r of currentDaily) {
      if (!dayMap.has(r.biz_date)) {
        dayMap.set(r.biz_date, { bizDate: r.biz_date, activeUsers: new Set(), visitors: new Set(), pv: 0, successCount: 0, effectiveMs: 0 });
      }
      const d = dayMap.get(r.biz_date);
      const id = `${r.subject_key_version}:${r.user_key}`;
      d.visitors.add(id);
      if (Number(r.subject_key_version) >= 1 && r.is_effective_active) d.activeUsers.add(id);
      d.pv += Number(r.page_view_count || 0);
      d.successCount += Number(r.success_count || 0);
      d.effectiveMs += Number(r.effective_ms || 0);
    }
    const dailySeries = Array.from(dayMap.values())
      .sort((a, b) => a.bizDate.localeCompare(b.bizDate))
      .map((d) => ({
        bizDate: d.bizDate,
        activeRegisteredUsers: d.activeUsers.size,
        visitors: d.visitors.size,
        pv: d.pv,
        successCount: d.successCount,
        avgDurationSec: d.activeUsers.size ? Math.round((d.effectiveMs / 1000) / d.activeUsers.size) : 0,
      }));

    // 24 小时分布（补齐 0..23 时）
    const hourLookup = new Map(hourlyRows.map((r) => [Number(r.hour), r]));
    const hourly = Array.from({ length: 24 }, (_, hr) => {
      const hit = hourLookup.get(hr);
      return {
        hour: hr,
        label: `${String(hr).padStart(2, '0')}:00`,
        pageViews: hit ? Number(hit.page_views || 0) : 0,
        registeredUsers: hit ? Number(hit.registered_users || 0) : 0,
        visitors: hit ? Number(hit.visitors || 0) : 0,
      };
    });

    // 分层分布（基于 horizonRows 计算已观测的注册用户分层）
    const segmentCounts = new Map();
    for (const segKey of VALID_SEGMENTS) segmentCounts.set(segKey, 0);
    const subjectHorizon = new Map();
    const recent7From = Domain.addDaysShanghai(win.toDate, -6);
    const prev23From = Domain.addDaysShanghai(win.toDate, -29);
    const prev23To = Domain.addDaysShanghai(win.toDate, -7);

    for (const hr of filterDailyByCohorts(horizonRows, { membership, learner })) {
      const k = `${hr.subject_key_version}:${hr.user_key}`;
      if (!subjectHorizon.has(k)) {
        subjectHorizon.set(k, { activeDays7d: 0, activeDaysPrev23d: 0, lastActiveDate: null });
      }
      const st = subjectHorizon.get(k);
      if (hr.is_effective_active) {
        if (hr.biz_date >= recent7From && hr.biz_date <= win.toDate) st.activeDays7d += 1;
        else if (hr.biz_date >= prev23From && hr.biz_date <= prev23To) st.activeDaysPrev23d += 1;
        if (!st.lastActiveDate || hr.biz_date > st.lastActiveDate) st.lastActiveDate = hr.biz_date;
      }
    }
    const observedDays = Math.max(1, (coverageDays.length || 1));
    for (const st of subjectHorizon.values()) {
      const seg = Domain.classifyUserSegment({
        asOfDate: win.toDate,
        activeDays7d: st.activeDays7d,
        activeDaysPrev23d: st.activeDaysPrev23d,
        lastActiveDate: st.lastActiveDate,
        observedDays: Math.min(30, observedDays + 14),
      });
      segmentCounts.set(seg, (segmentCounts.get(seg) || 0) + 1);
    }
    const segments = Array.from(segmentCounts.entries()).map(([key, users]) => ({
      segment: key,
      label: Catalog.formatLabel('segments', key, key),
      users,
    }));

    // 热门功能（取第一名做摘要）
    const allFeatureRows = await repo.readAllFeatureDailyRows({
      fromDate: win.fromDate,
      toDate: win.toDate,
      trafficScope,
      metricVersion: METRIC_VERSION,
    });
    const featureUsersMap = new Map();
    for (const r of filterDailyByCohorts(allFeatureRows, { membership, learner })) {
      if (!r.is_effective_active) continue;
      if (!featureUsersMap.has(r.feature_key)) featureUsersMap.set(r.feature_key, new Set());
      featureUsersMap.get(r.feature_key).add(`${r.subject_key_version}:${r.user_key}`);
    }
    let topFeature = null;
    for (const [fk, usersSet] of featureUsersMap.entries()) {
      if (!topFeature || usersSet.size > topFeature.users) {
        topFeature = { featureKey: fk, featureLabel: Catalog.formatLabel('features', fk, fk), users: usersSet.size };
      }
    }

    const topFailureRow = topFailures[0] || null;
    const topFailure = topFailureRow ? {
      featureKey: topFailureRow.feature_key || 'home',
      featureLabel: Catalog.formatLabel('features', topFailureRow.feature_key || 'home', '功能操作'),
      actionLabel: Catalog.formatLabel('actions', topFailureRow.action_code, topFailureRow.action_code),
      failureCount: Number(topFailureRow.failure_count || 0),
      affectedUsers: Number(topFailureRow.affected_users || 0),
    } : null;

    // 新注册当天有效使用人数
    const newRegUsers = await repo.readNewRegisteredUsersInWindow({ startAt: win.start, endAt: win.end });
    let newUsersActive = 0;
    for (const u of newRegUsers) {
      const uk = siteAnalytics.subjectKeyV2(u.subject_identity, siteAnalytics.subjectKeyVersion());
      if (uk && curSummary.registeredMap.has(`${siteAnalytics.subjectKeyVersion()}:${uk}`)) {
        const entry = curSummary.registeredMap.get(`${siteAnalytics.subjectKeyVersion()}:${uk}`);
        if (entry.activeDays.size > 0) newUsersActive += 1;
      }
    }

    // 版本上线前后对比
    const versions = readChangelogEntries().slice(0, 6).map((v) => ({
      version: v.version || '--',
      date: v.date || '--',
      highlights: Array.isArray(v.items) ? v.items.slice(0, 3) : [],
    }));

    const summary = Domain.buildOperationsSummary({
      asOf: win.asOf,
      isToday: win.isToday,
      activeRegisteredUsers: curSummary.registeredUsersActive,
      prevActiveRegisteredUsers: prevSummary.registeredUsersActive,
      topFeature,
      newUsersToday: newRegistrations,
      newUsersActiveToday: newUsersActive,
      topFailure,
    });

    const coverage = buildCoverageSummary(coverageDays, coverageBounds, rollupState);

    return {
      timezone: Domain.TIMEZONE,
      from: win.start.toISOString(),
      to: win.end.toISOString(),
      fromDate: win.fromDate,
      toDate: win.toDate,
      asOf: win.asOf.toISOString(),
      metricVersion: METRIC_VERSION,
      trafficScope,
      comparisonLabel: win.comparison.label,
      coverage,
      recentPublishedThrough: recent5m && recent5m.latest_received_at
        ? new Date(recent5m.latest_received_at).toISOString()
        : null,
      metrics: {
        registeredUsersActive: {
          value: curSummary.registeredUsersActive,
          previous: prevSummary.registeredUsersActive,
          delta: curSummary.registeredUsersActive - prevSummary.registeredUsersActive,
          label: '有效使用登录用户',
        },
        registeredUsersNew: {
          value: newRegistrations,
          previous: compRegistrations,
          delta: newRegistrations - compRegistrations,
          label: '新增注册用户',
        },
        visitorUv: {
          value: curSummary.visitorUv,
          previous: prevSummary.visitorUv,
          delta: curSummary.visitorUv - prevSummary.visitorUv,
          estimated: true,
          label: '独立访客（浏览器标识估计）',
        },
        effectiveDurationSec: {
          medianSec: curSummary.medianDurationSec,
          avgSec: curSummary.avgDurationSec,
          prevMedianSec: prevSummary.medianDurationSec,
          estimated: true,
          label: '人均有效停留（中位数/均值）',
        },
        featureKeyCompletions: {
          users: curSummary.keyCompletionUsers,
          count: curSummary.totalSuccess,
          previousUsers: prevSummary.keyCompletionUsers,
          label: '关键成功人数与次数',
        },
        recent5mVisitors: {
          value: Number(recent5m && recent5m.recent_visitors || 0),
          registeredUsers: Number(recent5m && recent5m.recent_registered_users || 0),
          estimated: true,
          label: '近 5 分钟活跃访客（估计）',
        },
      },
      dailySeries,
      hourly,
      segments,
      versions,
      summary,
      nextDrilldown: {
        endpoint: '/api/admin/analytics/features',
        canQueryPeople: canViewPersonalJourney(actor),
      },
    };
  });
}

async function getFeaturesDashboard(query = {}, actor = null) {
  const parsed = parseV2Filters(query, actor);
  if (!parsed.ok) return parsed;
  const { window: win, feature, membership, learner, includeInternal, trafficScope } = parsed;

  const cacheKey = `v2:features:${win.rangeKey}:${win.fromDate}:${win.toDate}:${feature || 'all'}:${membership}:${learner}:${trafficScope}`;
  return siteAnalytics.cacheGet(cacheKey, 60000, async () => {
    const [rollupState, coverageBounds, coverageDays, rows, topActions] = await Promise.all([
      repo.readRollupStatus(METRIC_VERSION),
      repo.readCoverageBounds(METRIC_VERSION),
      repo.readCoverageDays(win.fromDate, win.toDate, METRIC_VERSION),
      repo.readAllFeatureDailyRows({
        fromDate: win.fromDate,
        toDate: win.toDate,
        trafficScope,
        featureKey: feature,
        metricVersion: METRIC_VERSION,
      }),
      repo.readTopActions({
        startAt: win.start,
        endAt: win.end,
        includeInternal,
        featureKey: feature,
        limit: 25,
      }),
    ]);

    const filteredRows = filterDailyByCohorts(rows, { membership, learner });
    const byFeature = new Map();

    for (const r of filteredRows) {
      if (!byFeature.has(r.feature_key)) {
        byFeature.set(r.feature_key, {
          featureKey: r.feature_key,
          visitors: new Set(),
          registeredActive: new Set(),
          completedRegistered: new Set(),
          perUserDuration: new Map(),
          pageViewCount: 0,
          actionCount: 0,
          visitStarts: 0,
          successCount: 0,
          failureCount: 0,
          effectiveMs: 0,
        });
      }
      const bucket = byFeature.get(r.feature_key);
      const idKey = `${r.subject_key_version}:${r.user_key}`;
      if (r.is_visited) bucket.visitors.add(idKey);
      if (Number(r.subject_key_version) >= 1 && r.is_effective_active) {
        bucket.registeredActive.add(idKey);
        bucket.perUserDuration.set(idKey, (bucket.perUserDuration.get(idKey) || 0) + Number(r.effective_ms || 0));
      }
      if (Number(r.subject_key_version) >= 1 && r.is_key_completed) {
        bucket.completedRegistered.add(idKey);
      }
      bucket.pageViewCount += Number(r.page_view_count || 0);
      bucket.actionCount += Number(r.action_count || 0);
      bucket.visitStarts += Number(r.visit_starts || 0);
      bucket.successCount += Number(r.success_count || 0);
      bucket.failureCount += Number(r.failure_count || 0);
      bucket.effectiveMs += Number(r.effective_ms || 0);
    }

    const catalogKeys = feature ? [feature] : Object.keys(Catalog.FEATURES);
    const list = catalogKeys.map((fk) => {
      const def = Catalog.FEATURES[fk] || { label: fk, firstAvailableDate: null };
      const agg = byFeature.get(fk);
      const activeCount = agg ? agg.registeredActive.size : 0;
      const visitorCount = agg ? agg.visitors.size : 0;
      const completedCount = agg ? agg.completedRegistered.size : 0;
      const notCollected = Boolean(def.firstAvailableDate && win.toDate < def.firstAvailableDate && visitorCount === 0);
      const completionEval = Domain.evaluateSampleThreshold(completedCount, activeCount);
      const durSeconds = agg ? Array.from(agg.perUserDuration.values()).map((ms) => Math.round(ms / 1000)) : [];
      const medianSec = Domain.median(durSeconds);
      const avgSec = durSeconds.length ? Math.round(durSeconds.reduce((a, b) => a + b, 0) / durSeconds.length) : 0;

      return {
        featureKey: fk,
        label: def.label || Catalog.formatLabel('features', fk, fk),
        firstAvailableDate: def.firstAvailableDate || null,
        status: notCollected ? 'not_collected' : visitorCount === 0 ? 'no_data' : 'ok',
        statusLabel: notCollected ? '尚未采集' : visitorCount === 0 ? '暂无数据' : '已采集',
        activeUsers: activeCount,
        visitorCount,
        completedUsers: completedCount,
        pageViewCount: agg ? agg.pageViewCount : 0,
        actionCount: agg ? agg.actionCount : 0,
        visitStarts: agg ? agg.visitStarts : 0,
        successCount: agg ? agg.successCount : 0,
        failureCount: agg ? agg.failureCount : 0,
        medianDurationSec: medianSec != null ? Math.round(medianSec) : 0,
        avgDurationSec: avgSec,
        completionRate: completionEval,
      };
    }).sort((a, b) => b.activeUsers - a.activeUsers || b.visitorCount - a.visitorCount);

    // 功能价值四象限
    const quadrantInput = list
      .filter((item) => item.status === 'ok' && item.activeUsers > 0)
      .map((item) => ({
        featureKey: item.featureKey,
        featureLabel: item.label,
        users: item.activeUsers,
        medianDurationSec: item.medianDurationSec,
        completions: item.completedUsers,
      }));
    const quadrant = Domain.computeFeatureValueQuadrant(quadrantInput);

    const actions = topActions.map((row) => ({
      actionCode: row.action_code,
      actionLabel: Catalog.formatLabel('actions', row.action_code, row.action_code),
      featureKey: row.feature_key || '',
      featureLabel: Catalog.formatLabel('features', row.feature_key || '', '全站'),
      uniqueSubjects: Number(row.unique_subjects || 0),
      totalCount: Number(row.total_count || 0),
      successCount: Number(row.success_count || 0),
      failureCount: Number(row.failure_count || 0),
    }));

    return {
      timezone: Domain.TIMEZONE,
      from: win.start.toISOString(),
      to: win.end.toISOString(),
      asOf: win.asOf.toISOString(),
      metricVersion: METRIC_VERSION,
      trafficScope,
      coverage: buildCoverageSummary(coverageDays, coverageBounds, rollupState),
      features: list,
      quadrant,
      actions,
      nextDrilldown: {
        canQueryPeople: canViewPersonalJourney(actor),
      },
    };
  });
}

async function getFunnelsDashboard(query = {}, actor = null) {
  const parsed = parseV2Filters(query, actor);
  if (!parsed.ok) return parsed;
  const { window: win, includeInternal, trafficScope } = parsed;

  const requestedFunnel = String(query.funnel || '').trim();
  const funnelKeys = requestedFunnel
    ? [requestedFunnel]
    : Object.keys(Catalog.FUNNELS);

  for (const fk of funnelKeys) {
    if (!Object.prototype.hasOwnProperty.call(Catalog.FUNNELS, fk)) {
      return { ok: false, status: 400, code: 'INVALID_FUNNEL', error: `不支持的转化流程标识：${fk}` };
    }
  }

  const cacheKey = `v2:funnels:${win.rangeKey}:${win.fromDate}:${win.toDate}:${requestedFunnel || 'all'}:${trafficScope}`;
  return siteAnalytics.cacheGet(cacheKey, 60000, async () => {
    // 为跨访问 30 天转化多读未来最多 30 天的结果事件（不超过 win.asOf）
    const maxHorizonMs = Math.min(win.asOf.getTime(), win.end.getTime() + 30 * 86400000);
    const [rollupState, coverageBounds, coverageDays, orderedEvents] = await Promise.all([
      repo.readRollupStatus(METRIC_VERSION),
      repo.readCoverageBounds(METRIC_VERSION),
      repo.readCoverageDays(win.fromDate, win.toDate, METRIC_VERSION),
      repo.readOrderedEventsForWindow({
        startAt: win.start,
        endAt: new Date(maxHorizonMs),
        includeInternal,
        limit: 30000,
      }),
    ]);

    const entryEvents = orderedEvents.filter((ev) => new Date(ev.occurred_at) < win.end);

    const funnels = funnelKeys.map((fk) => {
      const def = Catalog.FUNNELS[fk];
      const computed = Domain.computeFunnel(orderedEvents, def, {
        windowStart: win.start,
        windowEnd: win.end,
        asOf: win.asOf,
      });
      return {
        funnelKey: fk,
        label: def.label,
        evidenceType: def.evidenceType || 'browse_sequence',
        evidenceLabel: def.evidenceType === 'exact_flow_ref'
          ? '同单号精准业务关联'
          : def.evidenceType === 'subject_cross_visit'
            ? '同账号跨访问关联'
            : '同访问行为顺序估算',
        note: def.note || '',
        ...computed,
      };
    });

    const flows = Domain.computeFlowTransitions(entryEvents, 12);

    return {
      timezone: Domain.TIMEZONE,
      from: win.start.toISOString(),
      to: win.end.toISOString(),
      asOf: win.asOf.toISOString(),
      metricVersion: METRIC_VERSION,
      trafficScope,
      coverage: buildCoverageSummary(coverageDays, coverageBounds, rollupState),
      funnels,
      flows,
      nextDrilldown: {
        canQueryPeople: canViewPersonalJourney(actor),
      },
    };
  });
}

async function getRetentionDashboard(query = {}, actor = null) {
  const parsed = parseV2Filters(query, actor);
  if (!parsed.ok) return parsed;
  const { window: win, membership, learner, trafficScope, allowMembershipBreakdown, allowLearnerBreakdown } = parsed;

  const cacheKey = `v2:retention:${win.rangeKey}:${win.fromDate}:${win.toDate}:${membership}:${learner}:${trafficScope}:${allowMembershipBreakdown ? 1 : 0}:${allowLearnerBreakdown ? 1 : 0}`;
  return siteAnalytics.cacheGet(cacheKey, 60000, async () => {
    const horizonOffsets = [1, 3, 7, 14, 30];
    const maxOffset = 30;
    const horizonEndDate = Domain.shanghaiDateOf(
      new Date(Math.min(win.asOf.getTime(), Domain.shanghaiDayStart(Domain.addDaysShanghai(win.toDate, maxOffset)).getTime()))
    );

    const [rollupState, coverageBounds, coverageDays, historyRows, regUsers] = await Promise.all([
      repo.readRollupStatus(METRIC_VERSION),
      repo.readCoverageBounds(METRIC_VERSION),
      repo.readCoverageDays(win.fromDate, win.toDate, METRIC_VERSION),
      repo.readRegisteredActiveHistory({
        fromDate: win.fromDate,
        toDate: win.toDate,
        horizonEndDate: horizonEndDate >= win.fromDate ? horizonEndDate : win.toDate,
        trafficScope,
        metricVersion: METRIC_VERSION,
      }),
      repo.readNewRegisteredUsersInWindow({ startAt: win.start, endAt: win.end }),
    ]);

    const filteredHistory = filterDailyByCohorts(historyRows, { membership, learner });
    const subjectMap = new Map();
    const cohortDates = new Map();

    for (const row of filteredHistory) {
      const id = `${row.subject_key_version}:${row.user_key}`;
      if (!subjectMap.has(id)) {
        subjectMap.set(id, {
          firstActiveDate: row.first_active_date,
          activeDates: new Set(),
          membershipAtEntry: row.membership_at_day,
          learnerAtEntry: row.learner_at_day,
        });
      }
      const entry = subjectMap.get(id);
      entry.activeDates.add(row.active_date);
      if (!cohortDates.has(row.first_active_date)) cohortDates.set(row.first_active_date, new Set());
      cohortDates.get(row.first_active_date).add(id);
    }

    const asOfDate = Domain.shanghaiDateOf(win.asOf);
    const computeOffsetsForIds = (idList) => {
      const result = {};
      for (const offset of horizonOffsets) {
        let maturedCohortSize = 0;
        let retained = 0;
        let pendingCount = 0;
        for (const id of idList) {
          const item = subjectMap.get(id);
          const targetDate = Domain.addDaysShanghai(item.firstActiveDate, offset);
          if (targetDate > asOfDate) {
            pendingCount += 1;
            continue;
          }
          maturedCohortSize += 1;
          if (item.activeDates.has(targetDate)) retained += 1;
        }
        if (maturedCohortSize === 0 && pendingCount > 0) {
          result[`d${offset}`] = {
            offsetDays: offset,
            status: 'observing',
            display: '观察中',
            numerator: 0,
            denominator: 0,
            pendingCohort: pendingCount,
            rate: null,
          };
        } else {
          const evalRes = Domain.evaluateSampleThreshold(retained, maturedCohortSize);
          result[`d${offset}`] = {
            offsetDays: offset,
            pendingCohort: pendingCount,
            ...evalRes,
          };
        }
      }
      return result;
    };

    const allIds = Array.from(subjectMap.keys());
    const summaryOffsets = computeOffsetsForIds(allIds);

    const cohorts = Array.from(cohortDates.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([cohortDate, idsSet]) => ({
        cohortDate,
        cohortSize: idsSet.size,
        offsets: computeOffsetsForIds(Array.from(idsSet)),
      }));

    // 授权对比分组：仅当具备对应管理权限时才计算并下发社群会员/课程学员对比，避免口径泄漏
    const comparisons = [];
    if (allowMembershipBreakdown) {
      const memIds = allIds.filter((id) => subjectMap.get(id).membershipAtEntry === 'member');
      const nonMemIds = allIds.filter((id) => subjectMap.get(id).membershipAtEntry === 'non_member');
      comparisons.push(
        { group: 'member', label: '社群会员（入组时）', cohortSize: memIds.length, offsets: computeOffsetsForIds(memIds) },
        { group: 'non_member', label: '非会员（入组时）', cohortSize: nonMemIds.length, offsets: computeOffsetsForIds(nonMemIds) }
      );
    }
    if (allowLearnerBreakdown) {
      const learnIds = allIds.filter((id) => subjectMap.get(id).learnerAtEntry === 'learner');
      const nonLearnIds = allIds.filter((id) => subjectMap.get(id).learnerAtEntry === 'non_learner');
      comparisons.push(
        { group: 'learner', label: '课程学员（入组时）', cohortSize: learnIds.length, offsets: computeOffsetsForIds(learnIds) },
        { group: 'non_learner', label: '非学员（入组时）', cohortSize: nonLearnIds.length, offsets: computeOffsetsForIds(nonLearnIds) }
      );
    }

    // 新注册首次有效使用与次日再活跃（7 日窗口）
    const activeRegMap = new Map();
    const curKeyVer = siteAnalytics.subjectKeyVersion();
    let nuxFirstActive = 0;
    let nuxRevisit = 0;
    for (const u of regUsers) {
      const uk = siteAnalytics.subjectKeyV2(u.subject_identity, curKeyVer);
      const id = uk ? `${curKeyVer}:${uk}` : null;
      const item = id ? subjectMap.get(id) : null;
      if (!item) continue;
      activeRegMap.set(id, item);
      const regDate = Domain.shanghaiDateOf(u.created_at);
      if (Domain.daysBetweenShanghai(regDate, item.firstActiveDate) <= 7) {
        nuxFirstActive += 1;
        if (item.activeDates.size >= 2) nuxRevisit += 1;
      }
    }

    return {
      timezone: Domain.TIMEZONE,
      from: win.start.toISOString(),
      to: win.end.toISOString(),
      fromDate: win.fromDate,
      toDate: win.toDate,
      asOf: win.asOf.toISOString(),
      metricVersion: METRIC_VERSION,
      trafficScope,
      coverage: buildCoverageSummary(coverageDays, coverageBounds, rollupState),
      cohortDefinition: '按选定区间内首次产生有效使用的注册账号入组',
      totalCohortUsers: allIds.length,
      summaryOffsets,
      cohorts,
      comparisons,
      newUserActivation: {
        registeredUsers: regUsers.length,
        activatedWithin7d: nuxFirstActive,
        revisitedAfterActivation: nuxRevisit,
        activationRate: Domain.evaluateSampleThreshold(nuxFirstActive, regUsers.length),
      },
      nextDrilldown: {
        canQueryPeople: canViewPersonalJourney(actor),
      },
    };
  });
}

async function queryPeople(body = {}, actor = null, reqMeta = {}) {
  if (!canViewPersonalJourney(actor)) {
    return {
      ok: false,
      status: 403,
      code: 'PERMISSION_DENIED',
      error: '个人行为名单与轨迹查询仅限网站所有者且同时具备个人行为轨迹与网站数据查看权限时访问',
    };
  }

  const queryInput = body || {};
  const parsed = parseV2Filters(queryInput, actor);
  if (!parsed.ok) return parsed;
  const { window: win, feature, segment, membership, learner, trafficScope, allowMembershipBreakdown, allowLearnerBreakdown } = parsed;

  const search = String(queryInput.search || '').trim();
  if (search && !hasPerm(actor, 'users.read')) {
    return { ok: false, status: 403, code: 'PERMISSION_DENIED', error: '按账号搜索需要用户列表查看权限' };
  }

  const sortFieldRaw = String(queryInput.sortBy || 'last_active_at').trim();
  const sortOrder = String(queryInput.sortDir || 'desc').toLowerCase() === 'asc' ? 1 : -1;
  const allowedSorts = new Set(['active_ms', 'active_days', 'last_active_at', 'created_at', 'action_count']);
  if (!allowedSorts.has(sortFieldRaw)) {
    return { ok: false, status: 400, code: 'INVALID_SORT', error: '不支持的排序字段' };
  }

  const limit = Math.min(Math.max(Number(queryInput.limit) || 20, 1), 50);
  const offset = Math.max(Number(queryInput.offset) || 0, 0);

  const [rollupState, coverageBounds, coverageDays, dailyRows, horizonRows, users] = await Promise.all([
    repo.readRollupStatus(METRIC_VERSION),
    repo.readCoverageBounds(METRIC_VERSION),
    repo.readCoverageDays(win.fromDate, win.toDate, METRIC_VERSION),
    repo.readUserDailyFeatureRows({
      fromDate: win.fromDate,
      toDate: win.toDate,
      trafficScope,
      featureKey: feature || Catalog.WHO_SITE_FEATURE_KEY,
      metricVersion: METRIC_VERSION,
    }),
    repo.readRegisteredUserDailyAllHorizon({
      fromDate: Domain.addDaysShanghai(win.toDate, -29),
      toDate: win.toDate,
      trafficScope,
      metricVersion: METRIC_VERSION,
    }),
    repo.readAuthorizedUsers({
      includeMembership: allowMembershipBreakdown,
      includeLearner: allowLearnerBreakdown,
    }),
  ]);

  const keyVer = siteAnalytics.subjectKeyVersion();
  const dailyByKey = new Map();
  for (const r of dailyRows) {
    if (Number(r.subject_key_version) < 1) continue;
    const k = `${r.subject_key_version}:${r.user_key}`;
    if (!dailyByKey.has(k)) {
      dailyByKey.set(k, {
        activeDays: 0,
        effectiveMs: 0,
        actionCount: 0,
        successCount: 0,
        failureCount: 0,
        lastActiveDate: null,
        lastEventAt: null,
      });
    }
    const item = dailyByKey.get(k);
    if (r.is_effective_active) {
      item.activeDays += 1;
      if (!item.lastActiveDate || r.biz_date > item.lastActiveDate) item.lastActiveDate = r.biz_date;
    }
    item.effectiveMs += Number(r.effective_ms || 0);
    item.actionCount += Number(r.action_count || 0);
    item.successCount += Number(r.success_count || 0);
    item.failureCount += Number(r.failure_count || 0);
    if (r.last_event_at && (!item.lastEventAt || new Date(r.last_event_at) > new Date(item.lastEventAt))) {
      item.lastEventAt = r.last_event_at;
    }
  }

  const recent7From = Domain.addDaysShanghai(win.toDate, -6);
  const prev23From = Domain.addDaysShanghai(win.toDate, -29);
  const prev23To = Domain.addDaysShanghai(win.toDate, -7);
  const segByKey = new Map();
  for (const hr of horizonRows) {
    const k = `${hr.subject_key_version}:${hr.user_key}`;
    if (!segByKey.has(k)) segByKey.set(k, { activeDays7d: 0, activeDaysPrev23d: 0, lastActiveDate: null });
    const st = segByKey.get(k);
    if (hr.is_effective_active) {
      if (hr.biz_date >= recent7From && hr.biz_date <= win.toDate) st.activeDays7d += 1;
      else if (hr.biz_date >= prev23From && hr.biz_date <= prev23To) st.activeDaysPrev23d += 1;
      if (!st.lastActiveDate || hr.biz_date > st.lastActiveDate) st.lastActiveDate = hr.biz_date;
    }
  }

  const searchLower = search.toLowerCase();
  const observedDays = Math.min(30, Math.max(1, coverageDays.length + 14));

  const matched = [];
  for (const u of users) {
    if (searchLower) {
      const hitUser = String(u.username || '').toLowerCase().includes(searchLower);
      const hitNick = String(u.display_name || '').toLowerCase().includes(searchLower);
      if (!hitUser && !hitNick) continue;
    }
    if (membership !== 'all') {
      if (membership === 'member' && !u.is_member) continue;
      if (membership === 'non_member' && u.is_member) continue;
    }
    if (learner !== 'all') {
      if (learner === 'learner' && !u.is_learner) continue;
      if (learner === 'non_learner' && u.is_learner) continue;
    }

    const uk = siteAnalytics.subjectKeyV2(u.subject_identity, keyVer);
    const mapKey = uk ? `${keyVer}:${uk}` : '';
    const stats = mapKey ? (dailyByKey.get(mapKey) || null) : null;
    if (feature && (!stats || (stats.actionCount === 0 && stats.effectiveMs === 0))) continue;

    const segInfo = mapKey && segByKey.get(mapKey)
      ? segByKey.get(mapKey)
      : { activeDays7d: 0, activeDaysPrev23d: 0, lastActiveDate: null };
    const createdDate = Domain.shanghaiDateOf(u.created_at);
    const regDays = Domain.daysBetweenShanghai(createdDate, win.toDate);
    const userSegment = Domain.classifyUserSegment({
      asOfDate: win.toDate,
      registeredAtDate: createdDate,
      activeDays7d: segInfo.activeDays7d,
      activeDaysPrev23d: segInfo.activeDaysPrev23d,
      lastActiveDate: segInfo.lastActiveDate,
      observedDays: regDays != null ? Math.min(observedDays, regDays + 1) : observedDays,
    });

    if (segment !== 'all' && userSegment !== segment) continue;

    matched.push({
      username: hasPerm(actor, 'users.read') ? u.username : `用户#${String(u.subject_identity).slice(0, 6)}`,
      displayName: hasPerm(actor, 'users.read') ? u.display_name : `成员-${String(u.subject_identity).slice(0, 6)}`,
      createdAt: u.created_at,
      analyticsOptOut: Boolean(u.analytics_opt_out),
      segment: userSegment,
      segmentLabel: Catalog.formatLabel('segments', userSegment, userSegment),
      activeDays: stats ? stats.activeDays : 0,
      effectiveMs: stats ? stats.effectiveMs : 0,
      effectiveDurationSec: stats ? Math.round(stats.effectiveMs / 1000) : 0,
      actionCount: stats ? stats.actionCount : 0,
      successCount: stats ? stats.successCount : 0,
      failureCount: stats ? stats.failureCount : 0,
      lastEventAt: stats && stats.lastEventAt ? new Date(stats.lastEventAt).toISOString() : null,
      membershipLabel: allowMembershipBreakdown ? (u.is_member ? '社群会员' : '普通注册') : undefined,
      learnerLabel: allowLearnerBreakdown ? (u.is_learner ? '课程学员' : '非学员') : undefined,
      subjectRef: encryptSubjectRef({
        subjectId: u.subject_identity,
        subjectKeyVersion: keyVer,
        userKey: uk,
        actorUsername: actor.username,
      }),
    });
  }

  matched.sort((a, b) => {
    let cmp = 0;
    if (sortFieldRaw === 'active_ms') cmp = a.effectiveMs - b.effectiveMs;
    else if (sortFieldRaw === 'active_days') cmp = a.activeDays - b.activeDays;
    else if (sortFieldRaw === 'action_count') cmp = a.actionCount - b.actionCount;
    else if (sortFieldRaw === 'created_at') cmp = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    else {
      const ta = a.lastEventAt ? new Date(a.lastEventAt).getTime() : 0;
      const tb = b.lastEventAt ? new Date(b.lastEventAt).getTime() : 0;
      cmp = ta - tb;
    }
    return cmp * sortOrder;
  });

  const total = matched.length;
  const pageItems = matched.slice(offset, offset + limit);
  const queryToken = signQueryToken({
    a: actor.username,
    f: win.fromDate,
    t: win.toDate,
    s: trafficScope,
    snap: win.asOf.toISOString(),
    exp: Date.now() + QUERY_TOKEN_TTL_MS,
  });

  // 审计只记必要摘要：严禁记录搜索词、用户输入或具体行为细节
  await auditEvent({
    actor: actor.username,
    action: 'analytics.people_query',
    target: 'analytics_people',
    result: 'success',
    requestId: reqMeta.requestId || null,
    detail: `名单查询：返回 ${pageItems.length}/${total} 人`,
    metadata: {
      total,
      limit,
      offset,
      hasSearch: Boolean(search),
      trafficScope,
      feature: parsed.featureRaw,
      segment,
    },
  }).catch(() => {});

  return {
    timezone: Domain.TIMEZONE,
    from: win.start.toISOString(),
    to: win.end.toISOString(),
    fromDate: win.fromDate,
    toDate: win.toDate,
    asOf: win.asOf.toISOString(),
    metricVersion: METRIC_VERSION,
    trafficScope,
    coverage: buildCoverageSummary(coverageDays, coverageBounds, rollupState),
    queryToken,
    total,
    limit,
    offset,
    hasMore: offset + pageItems.length < total,
    items: pageItems,
  };
}

async function getPersonJourney(body = {}, actor = null, reqMeta = {}) {
  if (!canViewPersonalJourney(actor)) {
    return {
      ok: false,
      status: 403,
      code: 'PERMISSION_DENIED',
      error: '个人行为轨迹仅限网站所有者且同时具备个人行为轨迹与网站数据查看权限时查看',
    };
  }

  const input = body || {};
  const verifiedToken = verifyQueryToken(input.queryToken, actor.username);
  if (!verifiedToken.ok) {
    return { ok: false, status: 403, code: 'INVALID_QUERY_TOKEN', error: verifiedToken.error };
  }
  const decrypted = decryptSubjectRef(input.subjectRef, actor.username);
  if (!decrypted.ok) {
    return { ok: false, status: 400, code: 'INVALID_SUBJECT_REF', error: decrypted.error };
  }

  const { target } = decrypted;
  if (await repo.isSubjectDeleted(target.sv, target.uk)) {
    return { ok: false, status: 404, code: 'SUBJECT_DELETED', error: '该账号的统计轨迹已随删号清除' };
  }

  const snapPayload = verifiedToken.payload;
  const includeInternal = snapPayload.s === 'include_internal';
  const trafficScope = snapPayload.s === 'include_internal' ? 'include_internal' : 'exclude_internal';
  const calTo = snapPayload.t || Domain.shanghaiDateOf(new Date());
  const calFrom = Domain.addDaysShanghai(calTo, -29);

  const selectedDate = input.date ? String(input.date).slice(0, 10) : calTo;
  const dayStart = Domain.shanghaiDayStart(selectedDate);
  if (!dayStart) {
    return { ok: false, status: 400, code: 'INVALID_DATE', error: '轨迹日期格式不合法' };
  }
  const dayEnd = new Date(Math.min(dayStart.getTime() + 86400000, new Date(snapPayload.snap).getTime()));

  const [calendarRows, dayCoverage, rawEvents] = await Promise.all([
    repo.readSubjectCalendarRows({
      subjectKeyVersion: target.sv,
      userKey: target.uk,
      fromDate: calFrom,
      toDate: calTo,
      trafficScope,
      metricVersion: METRIC_VERSION,
    }),
    repo.readCoverageDays(calFrom, calTo, METRIC_VERSION),
    dayEnd > dayStart
      ? repo.readSubjectJourneyEvents({
        subjectKeyVersion: target.sv,
        userKey: target.uk,
        startAt: dayStart,
        endAt: dayEnd,
        includeInternal,
        limit: 500,
      })
      : Promise.resolve([]),
  ]);

  const covByDate = new Map(dayCoverage.map((d) => [d.biz_date, d]));
  const calendarMap = new Map(calendarRows.map((r) => [r.biz_date, r]));
  const calendar = [];
  for (let i = 29; i >= 0; i -= 1) {
    const dt = Domain.addDaysShanghai(calTo, -i);
    const cal = calendarMap.get(dt);
    const cov = covByDate.get(dt);
    calendar.push({
      bizDate: dt,
      active: Boolean(cal && cal.is_effective_active),
      visited: Boolean(cal && cal.is_visited),
      completed: Boolean(cal && cal.is_key_completed),
      effectiveDurationSec: cal ? Math.round(Number(cal.effective_ms || 0) / 1000) : 0,
      actionCount: cal ? Number(cal.action_count || 0) : 0,
      coverageStatus: cov ? cov.coverage_status : 'complete',
    });
  }

  const groupedVisits = Domain.groupVisits(rawEvents);
  const combinedVisits = (groupedVisits && Array.isArray(groupedVisits.visits) ? groupedVisits.visits : []).slice();
  if (groupedVisits && Array.isArray(groupedVisits.unattributed) && groupedVisits.unattributed.length) {
    combinedVisits.push({
      visitId: 'unattributed',
      startAt: groupedVisits.unattributed[0].occurred_at,
      endAt: groupedVisits.unattributed[groupedVisits.unattributed.length - 1].occurred_at,
      sessionMissing: true,
      effectiveMs: 0,
      events: groupedVisits.unattributed,
    });
  }
  const visits = combinedVisits.map((v) => {
    const collapsed = Domain.collapseJourneyEvents(v.events);
    const stepLabels = collapsed.map((ev) => ({
      eventId: ev.event_id,
      occurredAt: ev.occurred_at,
      occurredAtLabel: Domain.shanghaiDateTimeOf(ev.occurred_at),
      eventName: ev.event_name,
      eventLabel: Catalog.formatLabel('events', ev.event_name, '交互操作'),
      pageKey: ev.page_key,
      pageLabel: Catalog.formatLabel('pages', ev.page_key, '站内页面'),
      featureKey: ev.feature_key || '',
      featureLabel: Catalog.formatLabel('features', ev.feature_key || '', '全站'),
      actionKey: ev.action_key || '',
      actionLabel: ev.action_key ? Catalog.formatLabel('actions', ev.action_key, '') : '',
      resultStatus: ev.result_status || '',
      resultLabel: ev.result_status ? Catalog.formatLabel('results', ev.result_status, '') : '',
      deviceLabel: Catalog.formatLabel('devices', ev.device_type, '未知设备'),
      durationSec: ev.collapsedDurationMs ? Math.round(ev.collapsedDurationMs / 1000) : (ev.duration_ms ? Math.round(ev.duration_ms / 1000) : 0),
      collapsedCount: ev.collapsedCount || 1,
      estimated: ev.event_name === 'engagement' || Boolean(ev.collapsedDurationMs),
    }));

    return {
      visitId: v.visitId,
      startedAt: v.startAt,
      endedAt: v.endAt,
      startedAtLabel: Domain.shanghaiDateTimeOf(v.startAt),
      endedAtLabel: Domain.shanghaiDateTimeOf(v.endAt),
      sessionMissing: Boolean(v.sessionMissing),
      effectiveDurationSec: Math.round((v.effectiveMs || 0) / 1000),
      stepCount: stepLabels.length,
      steps: stepLabels,
    };
  });

  await auditEvent({
    actor: actor.username,
    action: 'analytics.people_journey',
    target: `subject:${String(target.uk).slice(0, 12)}`,
    result: 'success',
    requestId: reqMeta.requestId || null,
    detail: `查看单人行为轨迹：${selectedDate}`,
    metadata: {
      selectedDate,
      visitCount: visits.length,
      trafficScope,
    },
  }).catch(() => {});

  return {
    timezone: Domain.TIMEZONE,
    selectedDate,
    trafficScope,
    snapshotAsOf: snapPayload.snap,
    calendar,
    dayCoverageStatus: (covByDate.get(selectedDate) && covByDate.get(selectedDate).coverage_status) || 'complete',
    visits,
  };
}

async function applyInternalOverride(body = {}, actor = null, reqMeta = {}) {
  if (!hasPerm(actor, 'analytics.read') || !hasPerm(actor, 'access.manage')) {
    return {
      ok: false,
      status: 403,
      code: 'PERMISSION_DENIED',
      error: '修正内部账号统计分类需同时具备网站数据查看与权限分配权限',
    };
  }
  const input = body || {};
  const username = String(input.username || '').trim();
  const actorClass = String(input.actorClass || '').trim();
  const validFrom = input.validFrom ? new Date(input.validFrom) : null;
  const validTo = input.validTo ? new Date(input.validTo) : null;
  const reason = String(input.reason || '').trim();

  if (!username) return { ok: false, status: 400, error: '必须指定目标账号用户名' };
  if (!['external', 'internal_staff', 'internal_list'].includes(actorClass)) {
    return { ok: false, status: 400, error: '无效的流量分类，仅支持 external / internal_staff / internal_list' };
  }
  if (!validFrom || !Number.isFinite(validFrom.getTime())) {
    return { ok: false, status: 400, error: '生效开始时间格式不合法' };
  }
  if (validTo && (!Number.isFinite(validTo.getTime()) || validTo <= validFrom)) {
    return { ok: false, status: 400, error: '生效结束时间必须晚于开始时间' };
  }

  const target = await repo.readUserByUsernameForOverride(username);
  if (!target || !target.subject_identity) {
    return { ok: false, status: 404, error: '目标账号不存在' };
  }
  const keyVer = siteAnalytics.subjectKeyVersion();
  const userKey = siteAnalytics.subjectKeyV2(target.subject_identity, keyVer);

  const override = await repo.insertInternalOverride({
    subjectKeyVersion: keyVer,
    userKey,
    validFrom,
    validTo,
    actorClass,
    reason,
    operatorUsername: actor.username,
  });

  const recomputed = await siteAnalyticsRollup.recomputeSubjectDays({
    subjectKeyVersion: keyVer,
    userKey,
  });
  siteAnalytics.invalidateAnalyticsCache();

  await auditEvent({
    actor: actor.username,
    action: 'analytics.internal_override',
    target: username,
    result: 'success',
    requestId: reqMeta.requestId || null,
    detail: `修正账号流量分类为 ${actorClass}（重算 ${recomputed.dates || 0} 个自然日）`,
    metadata: {
      actorClass,
      recomputedDates: recomputed.dates || 0,
      updatedRows: recomputed.updatedRows || 0,
    },
  }).catch(() => {});

  return {
    ok: true,
    override,
    recomputed,
  };
}

module.exports = {
  METRIC_VERSION,
  parseV2Filters,
  canViewPersonalJourney,
  getActivityDashboard,
  getFeaturesDashboard,
  getFunnelsDashboard,
  getRetentionDashboard,
  queryPeople,
  getPersonJourney,
  applyInternalOverride,
};

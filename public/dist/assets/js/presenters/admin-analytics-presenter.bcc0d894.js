// 数据分析与系统健康 Presenter（View／Presenter 分离，严格零 DOM）。
// 职责：管理分析筛选状态、系统健康子页状态、钻取返回栈、序列防竞态与 API 取数。
var analyticsState = {
  viewMode: 'analytics', // analytics | system-health
  tab: 'cockpit', // cockpit | users | journey | features | retention | funnels | visitors
  healthTab: 'runtime', // runtime | data-health
  range: '30d', // today | yesterday | 7d | 30d | 90d | custom
  from: '',
  to: '',
  feature: 'all',
  segment: 'all',
  membership: 'all',
  learner: 'all',
  funnel: 'stock_selection_to_watchlist',
  internal: false,
  peopleSearch: '',
  peopleSortBy: 'last_active_at',
  peopleSortDir: 'desc',
  peopleOffset: 0,
  peopleLimit: 20,
  queryToken: '',
  selectedSubjectRef: '',
  selectedSubjectLabel: '',
  selectedDate: '',
  drilldownStack: [],
  activeHighlight: null,
  ready: false,
};

var analyticsRequest = 0;

function analyticsHasPerm(code) {
  if (typeof adminCanPermission === 'function') return adminCanPermission(code);
  if (typeof window !== 'undefined' && window.SiteAuth && typeof window.SiteAuth.hasAction === 'function') {
    return window.SiteAuth.hasAction(code);
  }
  return false;
}

function analyticsIsOwnerWithJourney() {
  var profile = typeof adminProfile === 'object' ? adminProfile : (window.SiteAuth && window.SiteAuth.getProfile ? window.SiteAuth.getProfile() : null);
  var roles = (profile && Array.isArray(profile.roles)) ? profile.roles : (window.SiteAuth && window.SiteAuth.getRoles ? window.SiteAuth.getRoles() : []);
  return Boolean(roles && roles.indexOf('role.site_owner') >= 0 && analyticsHasPerm('analytics.journey_read') && analyticsHasPerm('analytics.read'));
}

function analyticsBuildQueryString(extra) {
  var params = [];
  if (analyticsState.range === 'custom' && analyticsState.from && analyticsState.to) {
    params.push('from=' + encodeURIComponent(analyticsState.from));
    params.push('to=' + encodeURIComponent(analyticsState.to));
  } else {
    params.push('range=' + encodeURIComponent(analyticsState.range || '30d'));
  }
  if (analyticsState.internal) params.push('include_internal=1');
  if (analyticsState.feature && analyticsState.feature !== 'all') params.push('feature=' + encodeURIComponent(analyticsState.feature));
  if (analyticsState.segment && analyticsState.segment !== 'all') params.push('segment=' + encodeURIComponent(analyticsState.segment));
  if (analyticsHasPerm('access.manage') && analyticsState.membership && analyticsState.membership !== 'all') {
    params.push('membership=' + encodeURIComponent(analyticsState.membership));
  }
  if (analyticsHasPerm('course.admin_all') && analyticsState.learner && analyticsState.learner !== 'all') {
    params.push('learner=' + encodeURIComponent(analyticsState.learner));
  }
  if (extra && typeof extra === 'object') {
    Object.keys(extra).forEach(function (k) {
      if (extra[k] !== undefined && extra[k] !== null && extra[k] !== '') {
        params.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(extra[k])));
      }
    });
  }
  return '?' + params.join('&');
}

function analyticsApiGet(path) {
  return window.siteApi.get(path, { timeoutMs: 0, cache: 'no-store' }).then(function (r) {
    if (!r) throw new Error('网络异常');
    return { ok: Boolean(r.ok), status: r.status, data: r.payload || {} };
  });
}

function analyticsApiPost(path, body) {
  return window.siteApi.post(path, body || {}, { timeoutMs: 0 }).then(function (r) {
    if (!r) throw new Error('网络异常');
    return { ok: Boolean(r.ok), status: r.status, data: r.payload || {} };
  });
}

function adminAnalyticsPrepareContext(next) {
  if (!next || typeof next !== 'object') return;
  if (next.pushHistory) {
    analyticsState.drilldownStack.push({
      tab: analyticsState.tab,
      range: analyticsState.range,
      from: analyticsState.from,
      to: analyticsState.to,
      feature: analyticsState.feature,
      segment: analyticsState.segment,
      membership: analyticsState.membership,
      learner: analyticsState.learner,
      funnel: analyticsState.funnel,
      internal: analyticsState.internal,
      peopleOffset: analyticsState.peopleOffset,
      scrollY: Number(next.scrollY || 0),
    });
    if (analyticsState.drilldownStack.length > 10) analyticsState.drilldownStack.shift();
  }
  if (next.tab) analyticsState.tab = String(next.tab);
  if (next.range) analyticsState.range = String(next.range);
  if (next.feature !== undefined) analyticsState.feature = String(next.feature || 'all');
  if (next.segment !== undefined) analyticsState.segment = String(next.segment || 'all');
  if (next.funnel) analyticsState.funnel = String(next.funnel);
  analyticsState.activeHighlight = next.highlight || null;
}

function adminAnalyticsPopDrilldown() {
  if (!analyticsState.drilldownStack.length) return false;
  var prev = analyticsState.drilldownStack.pop();
  analyticsState.tab = prev.tab;
  analyticsState.range = prev.range;
  analyticsState.from = prev.from;
  analyticsState.to = prev.to;
  analyticsState.feature = prev.feature;
  analyticsState.segment = prev.segment;
  analyticsState.membership = prev.membership;
  analyticsState.learner = prev.learner;
  analyticsState.funnel = prev.funnel;
  analyticsState.internal = prev.internal;
  analyticsState.peopleOffset = prev.peopleOffset || 0;
  analyticsState.activeHighlight = null;
  analyticsLoad({ restoreScrollY: prev.scrollY });
  return true;
}

function analyticsBuildPeopleBody() {
  var body = {
    range: analyticsState.range === 'custom' ? undefined : analyticsState.range,
    from: analyticsState.range === 'custom' ? analyticsState.from : undefined,
    to: analyticsState.range === 'custom' ? analyticsState.to : undefined,
    include_internal: analyticsState.internal ? '1' : '0',
    feature: analyticsState.feature || 'all',
    segment: analyticsState.segment || 'all',
    sortBy: analyticsState.peopleSortBy || 'last_active_at',
    sortDir: analyticsState.peopleSortDir || 'desc',
    limit: analyticsState.peopleLimit || 20,
    offset: analyticsState.peopleOffset || 0,
  };
  if (analyticsHasPerm('users.read') && analyticsState.peopleSearch) {
    body.search = analyticsState.peopleSearch;
  }
  if (analyticsHasPerm('access.manage') && analyticsState.membership !== 'all') {
    body.membership = analyticsState.membership;
  }
  if (analyticsHasPerm('course.admin_all') && analyticsState.learner !== 'all') {
    body.learner = analyticsState.learner;
  }
  return body;
}

function analyticsLoad(options) {
  var opts = options || {};
  if (!window.analyticsPaintLoading()) return;
  var requestId = ++analyticsRequest;
  var qs = analyticsBuildQueryString();

  if (analyticsState.viewMode === 'system-health') {
    var hTab = analyticsState.healthTab === 'data-health' ? 'data-health' : 'runtime';
    analyticsApiGet('/api/admin/analytics/' + hTab + qs).then(function (result) {
      if (requestId !== analyticsRequest) return;
      window.analyticsPaintResult(result, opts);
    }).catch(function () {
      if (requestId === analyticsRequest) window.analyticsPaintError();
    });
    return;
  }

  var tab = analyticsState.tab || 'cockpit';
  if (tab === 'cockpit') {
    Promise.all([
      analyticsApiGet('/api/admin/analytics/activity' + qs),
      analyticsApiGet('/api/admin/analytics/features' + qs),
      analyticsApiGet('/api/admin/analytics/retention' + qs),
    ]).then(function (arr) {
      if (requestId !== analyticsRequest) return;
      var actRes = arr[0];
      window.analyticsPaintResult({
        ok: actRes.ok,
        status: actRes.status,
        data: actRes.data,
        featuresData: arr[1] && arr[1].ok ? arr[1].data : null,
        retentionData: arr[2] && arr[2].ok ? arr[2].data : null,
      }, opts);
    }).catch(function () { if (requestId === analyticsRequest) window.analyticsPaintError(); });
    return;
  }

  if (tab === 'users') {
    var canPeople = analyticsIsOwnerWithJourney();
    var pTasks = [analyticsApiGet('/api/admin/analytics/activity' + qs)];
    if (canPeople) pTasks.push(analyticsApiPost('/api/admin/analytics/people/query', analyticsBuildPeopleBody()));
    Promise.all(pTasks).then(function (arr) {
      if (requestId !== analyticsRequest) return;
      var actRes = arr[0];
      var pplRes = arr[1] || null;
      if (pplRes && pplRes.ok && pplRes.data && pplRes.data.queryToken) {
        analyticsState.queryToken = pplRes.data.queryToken;
      }
      window.analyticsPaintResult({
        ok: actRes.ok,
        status: actRes.status,
        data: actRes.data,
        peopleData: pplRes && pplRes.ok ? pplRes.data : null,
        peopleDenied: !canPeople,
      }, opts);
    }).catch(function () { if (requestId === analyticsRequest) window.analyticsPaintError(); });
    return;
  }

  if (tab === 'journey') {
    if (!analyticsIsOwnerWithJourney()) {
      window.analyticsPaintResult({
        ok: false,
        status: 403,
        data: { error: '个人行为轨迹仅限网站所有者且同时具备个人行为轨迹与网站数据查看权限时访问' },
      }, opts);
      return;
    }
    var qPromise = analyticsApiPost('/api/admin/analytics/people/query', analyticsBuildPeopleBody());
    qPromise.then(function (qRes) {
      if (requestId !== analyticsRequest) return;
      if (!qRes.ok) {
        window.analyticsPaintResult(qRes, opts);
        return;
      }
      var listData = qRes.data || {};
      analyticsState.queryToken = listData.queryToken || '';
      if (!analyticsState.selectedSubjectRef && Array.isArray(listData.items) && listData.items.length) {
        analyticsState.selectedSubjectRef = listData.items[0].subjectRef;
        analyticsState.selectedSubjectLabel = listData.items[0].displayName || listData.items[0].username || '';
      }
      if (!analyticsState.selectedSubjectRef || !analyticsState.queryToken) {
        window.analyticsPaintResult({ ok: true, data: listData, journeyData: null }, opts);
        return;
      }
      analyticsApiPost('/api/admin/analytics/people/journey', {
        queryToken: analyticsState.queryToken,
        subjectRef: analyticsState.selectedSubjectRef,
        date: analyticsState.selectedDate || listData.toDate || undefined,
      }).then(function (jRes) {
        if (requestId !== analyticsRequest) return;
        window.analyticsPaintResult({
          ok: true,
          data: listData,
          journeyData: jRes.ok ? jRes.data : null,
          journeyError: !jRes.ok ? (jRes.data && jRes.data.error) : '',
        }, opts);
      }).catch(function () {
        if (requestId === analyticsRequest) window.analyticsPaintResult({ ok: true, data: listData, journeyData: null }, opts);
      });
    }).catch(function () { if (requestId === analyticsRequest) window.analyticsPaintError(); });
    return;
  }

  if (tab === 'features') {
    analyticsApiGet('/api/admin/analytics/features' + qs).then(function (res) {
      if (requestId !== analyticsRequest) return;
      window.analyticsPaintResult(res, opts);
    }).catch(function () { if (requestId === analyticsRequest) window.analyticsPaintError(); });
    return;
  }

  if (tab === 'retention') {
    analyticsApiGet('/api/admin/analytics/retention' + qs).then(function (res) {
      if (requestId !== analyticsRequest) return;
      window.analyticsPaintResult(res, opts);
    }).catch(function () { if (requestId === analyticsRequest) window.analyticsPaintError(); });
    return;
  }

  if (tab === 'funnels') {
    var fQs = analyticsBuildQueryString({ funnel: analyticsState.funnel || 'stock_selection_to_watchlist' });
    analyticsApiGet('/api/admin/analytics/funnels' + fQs).then(function (res) {
      if (requestId !== analyticsRequest) return;
      window.analyticsPaintResult(res, opts);
    }).catch(function () { if (requestId === analyticsRequest) window.analyticsPaintError(); });
    return;
  }

  // visitors: 访客与来源（复用 v1 聚合指标：独立访客口径与行为分布）
  Promise.all([
    analyticsApiGet('/api/admin/analytics/overview' + qs),
    analyticsApiGet('/api/admin/analytics/traffic' + qs),
    analyticsApiGet('/api/admin/analytics/behavior' + qs),
  ]).then(function (arr) {
    if (requestId !== analyticsRequest) return;
    window.analyticsPaintResult({
      ok: arr[0].ok,
      status: arr[0].status,
      data: arr[0].data,
      trafficData: arr[1] && arr[1].ok ? arr[1].data : null,
      behaviorData: arr[2] && arr[2].ok ? arr[2].data : null,
    }, opts);
  }).catch(function () { if (requestId === analyticsRequest) window.analyticsPaintError(); });
}

function analyticsSelectPerson(subjectRef, label, date) {
  analyticsState.selectedSubjectRef = String(subjectRef || '');
  analyticsState.selectedSubjectLabel = String(label || '');
  if (date) analyticsState.selectedDate = String(date);
  analyticsLoad();
}

function analyticsSubmitOverride(payload) {
  return analyticsApiPost('/api/admin/analytics/internal-overrides', payload);
}

window.adminAnalyticsPrepareContext = adminAnalyticsPrepareContext;
window.adminAnalyticsPopDrilldown = adminAnalyticsPopDrilldown;
window.analyticsSelectPerson = analyticsSelectPerson;
window.analyticsSubmitOverride = analyticsSubmitOverride;
window.analyticsHasPerm = analyticsHasPerm;
window.analyticsIsOwnerWithJourney = analyticsIsOwnerWithJourney;

// 首页仪表盘 Presenter（批次4；2026-12-12 Items 03/06/17/21 重构为五张独立市场卡 + 登录工作台）
// 职责：
//   - 每张市场卡（articles / ipo / bondRisk / bondCycle / marketCycle）独立持有一个 siteApi.createRequestScope，
//     彻底移除成对 Promise.all 互相等待，先返回的卡片先绘制，单卡失败只重试该卡；
//   - 启用 expectJson: true，校验必需业务字段，严格区分解析失败/缺快照与有效空数组/合法零值；
//   - 同身份同范围保留 lastGood，异常时降级展示 stale（标明日期与原因）或 unavailable；
//   - 身份/账户/会话切换时立即 dispose 全部 scope、丢弃旧响应并清理上一用户缓存；
//   - 游客仅加载公开市场卡，绝不请求个人摘要、通知、研究记录或课程接口。
// 边界：role=presenter，不直接访问 DOM，界面渲染统一通过 window.home* / renderHomeHoldings 委托 View。
var homeDashboardLoading = false;
var homeMarketCyclesLoading = false;
var homeMarketCyclesLoaded = false;

var HOME_CARD_TTL_MS = 5 * 60 * 1000;
var homeDash = {
  epoch: 0,
  ownerKey: '',
  ownerUser: '',
  ownerIdentity: '',
  cards: Object.create(null),
  workbench: Object.create(null),
};

function homeOwnerSnapshot() {
  var user = typeof username === 'string' ? username : '';
  var identity = '';
  if (typeof window !== 'undefined' && window.SiteAuth && typeof window.SiteAuth.getAccountIdentity === 'function') {
    identity = String(window.SiteAuth.getAccountIdentity() || '');
  } else if (typeof accountIdentity === 'string') {
    identity = accountIdentity;
  }
  var epoch = (typeof window !== 'undefined' && window.SiteAuth && typeof window.SiteAuth.getSessionEpoch === 'function')
    ? Number(window.SiteAuth.getSessionEpoch() || 0)
    : 0;
  var acct = typeof currentAccount === 'string' ? currentAccount : '';
  return {
    user: user,
    identity: identity,
    sessionEpoch: epoch,
    account: acct,
    key: [user, identity, epoch].join('|'),
  };
}

function disposeAllHomeScopes() {
  Object.keys(homeDash.cards).forEach(function (k) {
    var c = homeDash.cards[k];
    if (c && c.scope && typeof c.scope.dispose === 'function') c.scope.dispose();
    if (c) {
      c.scope = null;
      c.inFlight = null;
      c.loadedAt = 0;
      c.lastGood = null;
      c.lastGoodOwner = '';
    }
  });
  Object.keys(homeDash.workbench).forEach(function (k) {
    var w = homeDash.workbench[k];
    if (w && w.scope && typeof w.scope.dispose === 'function') w.scope.dispose();
    if (w) {
      w.scope = null;
      w.inFlight = null;
    }
  });
}

function homeBegin() {
  var snap = homeOwnerSnapshot();
  if (homeDash.ownerKey !== snap.key) {
    disposeAllHomeScopes();
    homeDash.ownerUser = snap.user;
    homeDash.ownerIdentity = snap.identity;
    homeDash.ownerKey = snap.key;
    homeDash.epoch = (homeDash.epoch || 0) + 1;
    homeDashboardLoading = false;
    homeMarketCyclesLoading = false;
    homeMarketCyclesLoaded = false;
  }
  var epoch = homeDash.epoch;
  var ownerKey = homeDash.ownerKey;
  return function current() {
    var nowSnap = homeOwnerSnapshot();
    return homeDash.epoch === epoch && homeDash.ownerKey === ownerKey && nowSnap.key === ownerKey;
  };
}

function ensureCardState(key) {
  if (!homeDash.cards[key]) {
    homeDash.cards[key] = {
      key: key,
      scope: null,
      inFlight: null,
      ticket: 0,
      loadedAt: 0,
      lastGood: null,
      lastGoodOwner: '',
    };
  }
  var card = homeDash.cards[key];
  if (!card.scope && window.siteApi && typeof window.siteApi.createRequestScope === 'function') {
    card.scope = window.siteApi.createRequestScope({ viewId: 'home:' + key, accountIdentity: homeDash.ownerIdentity });
  }
  return card;
}

function ensureWorkbenchState(key) {
  if (!homeDash.workbench[key]) {
    homeDash.workbench[key] = { key: key, scope: null, inFlight: null, ticket: 0 };
  }
  var slot = homeDash.workbench[key];
  if (!slot.scope && window.siteApi && typeof window.siteApi.createRequestScope === 'function') {
    slot.scope = window.siteApi.createRequestScope({ viewId: 'home:wb:' + key, accountIdentity: homeDash.ownerIdentity });
  }
  return slot;
}

async function fetchHomeJson(path, options) {
  var reqOpts = Object.assign({ expectJson: true }, options || {});
  var res = await window.siteApi.get(path, reqOpts);
  if (!res.ok) {
    var err = new Error(res.error || (res.payload && res.payload.error) || ('接口返回 ' + res.status));
    err.status = res.status;
    err.errorCode = res.errorCode || (res.status >= 500 ? 'SERVER_ERROR' : 'REQUEST_FAILED');
    err.retryable = res.retryable !== false;
    err.aborted = Boolean(res.aborted);
    err.timedOut = Boolean(res.timedOut);
    return { ok: false, status: res.status, errorCode: err.errorCode, error: err };
  }
  return { ok: true, status: res.status, data: res.payload };
}

function makeFailureModel(errorCode, message, lastGood) {
  if (lastGood && lastGood.state === 'ready') {
    return Object.assign({}, lastGood, {
      state: 'stale',
      reasonCode: errorCode || 'REFRESH_FAILED',
      errorMessage: message || '刷新失败，当前展示上一份有效快照',
      retryable: true,
    });
  }
  return {
    state: 'unavailable',
    value: null,
    asOfDate: null,
    publishedAt: null,
    source: null,
    missing: [],
    reasonCode: errorCode || 'UNAVAILABLE',
    errorMessage: message || '数据暂不可用',
    retryable: true,
  };
}

function normalizeArticlesResponse(res, lastGood) {
  if (!res.ok) return makeFailureModel(res.errorCode, res.error && res.error.message, lastGood);
  var list = res.data;
  if (!Array.isArray(list)) {
    return makeFailureModel('INVALID_SHAPE', '文章列表格式异常', lastGood);
  }
  var valid = list.every(function (item) {
    return item && typeof item === 'object' && (item.id != null || item.slug != null);
  });
  if (!valid) return makeFailureModel('INVALID_SHAPE', '文章条目缺少有效标识', lastGood);
  return {
    state: 'ready',
    value: list,
    asOfDate: list[0] && list[0].published_at ? String(list[0].published_at).slice(0, 10) : null,
    publishedAt: list[0] ? (list[0].published_at || null) : null,
    source: 'knowledge_articles',
    missing: [],
    reasonCode: null,
    retryable: false,
  };
}

function normalizeIpoResponse(res, lastGood) {
  if (!res.ok) return makeFailureModel(res.errorCode, res.error && res.error.message, lastGood);
  var payload = res.data;
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.calendar)) {
    return makeFailureModel('INVALID_SHAPE', '打新日历缺少必需字段', lastGood);
  }
  var badDay = payload.calendar.some(function (day) {
    return !day || typeof day !== 'object' || typeof day.date !== 'string';
  });
  if (badDay) return makeFailureModel('INVALID_SHAPE', '打新日历条目格式异常', lastGood);
  return {
    state: 'ready',
    value: payload,
    asOfDate: payload.as_of_date || null,
    publishedAt: null,
    source: 'ipo_calendar',
    missing: [],
    reasonCode: null,
    retryable: false,
  };
}

function normalizeBondRiskResponse(res, lastGood) {
  if (!res.ok) return makeFailureModel(res.errorCode, res.error && res.error.message, lastGood);
  var payload = res.data;
  if (!payload || typeof payload !== 'object') {
    return makeFailureModel('INVALID_SHAPE', '可转债风险摘要格式异常', lastGood);
  }
  // 无快照状态：绝不显示全零分布，显式返回 unavailable/NO_SNAPSHOT
  if (payload.snapshot_available === false || (payload.updated_at === null && !payload.safety_counts)) {
    return {
      state: 'unavailable',
      value: null,
      asOfDate: payload.data_as_of || null,
      publishedAt: payload.published_at || null,
      source: 'bond_safety_snapshot',
      missing: ['snapshot'],
      reasonCode: 'NO_SNAPSHOT',
      errorMessage: '暂无可用快照',
      retryable: true,
    };
  }
  var counts = payload.safety_counts;
  if (!counts || typeof counts !== 'object') {
    return makeFailureModel('INVALID_SHAPE', '可转债风险摘要缺少分类计数', lastGood);
  }
  var keys = ['安全', '低风险', '中风险', '高风险', '未评级'];
  var sum = 0;
  for (var i = 0; i < keys.length; i += 1) {
    var v = Number(counts[keys[i]]);
    if (!Number.isInteger(v) || v < 0) {
      return makeFailureModel('INVALID_SHAPE', '可转债风险计数异常', lastGood);
    }
    sum += v;
  }
  if (!Number.isFinite(Number(payload.total)) || sum !== Number(payload.total)) {
    return makeFailureModel('INVALID_SHAPE', '可转债风险计数合计与总数不一致', lastGood);
  }
  return {
    state: payload.is_stale ? 'stale' : 'ready',
    value: payload,
    asOfDate: payload.data_as_of || null,
    publishedAt: payload.published_at || payload.updated_at || null,
    source: 'bond_safety_snapshot',
    missing: [],
    reasonCode: payload.is_stale ? (payload.stale_reason || 'STALE_SNAPSHOT') : null,
    retryable: Boolean(payload.is_stale),
  };
}

function normalizeBondCycleResponse(res, lastGood) {
  if (!res.ok) return makeFailureModel(res.errorCode, res.error && res.error.message, lastGood);
  var payload = res.data;
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.history)) {
    return makeFailureModel('INVALID_SHAPE', '可转债周期数据格式异常', lastGood);
  }
  return {
    state: payload.stale ? 'stale' : 'ready',
    value: payload,
    asOfDate: payload.source_trade_date || (payload.history.length ? payload.history[payload.history.length - 1].date : null),
    publishedAt: null,
    source: 'bond_cycle',
    missing: [],
    reasonCode: payload.stale ? 'STALE_DATA' : null,
    retryable: Boolean(payload.stale),
  };
}

function normalizeMarketCycleResponse(res, lastGood) {
  if (!res.ok) return makeFailureModel(res.errorCode, res.error && res.error.message, lastGood);
  var payload = res.data;
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.history)) {
    return makeFailureModel('INVALID_SHAPE', '股市周期数据格式异常', lastGood);
  }
  var current = payload.overview && payload.overview.current;
  var asOf = current ? (current.trade_date || current.date || null) : null;
  return {
    state: 'ready',
    value: payload,
    asOfDate: asOf,
    publishedAt: null,
    source: 'market_volatility',
    missing: [],
    reasonCode: null,
    retryable: false,
  };
}

var HOME_CARD_REGISTRY = {
  articles: {
    url: '/api/knowledge/latest?limit=5',
    ready: function () { return typeof window.homeArticlesReady !== 'function' || window.homeArticlesReady(); },
    normalize: normalizeArticlesResponse,
    paint: function (model) {
      if (model.state === 'ready' || (model.state === 'stale' && Array.isArray(model.value))) {
        if (typeof window.homePaintArticles === 'function') window.homePaintArticles(model.value, model);
      } else if (typeof window.homePaintArticlesError === 'function') {
        window.homePaintArticlesError(new Error(model.errorMessage || '最新文章加载失败'), model);
      }
    },
  },
  ipo: {
    url: '/api/ipo/calendar?days=90',
    normalize: normalizeIpoResponse,
    paint: function (model) {
      if (typeof window.homePaintIpo === 'function') window.homePaintIpo(model);
      else if (model.state === 'ready' && typeof renderHomeIpo === 'function') renderHomeIpo((model.value && model.value.calendar) || []);
    },
  },
  bondRisk: {
    url: '/api/bond-safety/bonds?view=summary',
    normalize: normalizeBondRiskResponse,
    paint: function (model) {
      if (typeof window.homePaintBondRisk === 'function') window.homePaintBondRisk(model);
      else if (model.state === 'ready' && typeof renderHomeBonds === 'function') renderHomeBonds(model.value);
    },
  },
  bondCycle: {
    url: '/api/bond-cycle?range=all&view=home&maxPoints=800',
    normalize: normalizeBondCycleResponse,
    paint: function (model) {
      if (typeof window.homePaintBondCycle === 'function') window.homePaintBondCycle(model);
      else if (model.state === 'ready' && typeof renderHomeBondCycle === 'function') renderHomeBondCycle(model.value);
    },
  },
  marketCycle: {
    url: '/api/market-volatility/home-cycle?range=20y',
    normalize: normalizeMarketCycleResponse,
    paint: function (model) {
      if (typeof window.homePaintMarketCycle === 'function') window.homePaintMarketCycle(model);
      else if (model.state === 'ready' && typeof renderHomeMarketCycle === 'function') renderHomeMarketCycle(model.value);
    },
  },
};

function refreshHomeCard(cardKey, options) {
  var opts = options || {};
  var def = HOME_CARD_REGISTRY[cardKey];
  if (!def) return Promise.resolve(null);
  if (typeof def.ready === 'function' && !def.ready()) return Promise.resolve(null);

  var current = homeBegin();
  var ownerKey = homeDash.ownerKey;
  var card = ensureCardState(cardKey);

  // 非强制刷新且在有效期内：复用已就绪状态，不重复请求
  if (!opts.force && card.lastGood && card.lastGoodOwner === ownerKey && (Date.now() - card.loadedAt) < HOME_CARD_TTL_MS) {
    def.paint(card.lastGood);
    return Promise.resolve(card.lastGood);
  }
  // 相同卡片在途请求合并，避免重复并发
  if (!opts.force && card.inFlight) {
    return card.inFlight;
  }

  var ticket = ++card.ticket;
  var lastGood = card.lastGoodOwner === ownerKey ? card.lastGood : null;

  var exec = async function () {
    try {
      var res;
      if (card.scope && typeof card.scope.run === 'function') {
        var wrapped = await card.scope.run(function (ctx) {
          return fetchHomeJson(def.url, { signal: ctx && ctx.signal });
        });
        if (!wrapped || wrapped.stale) return null;
        res = wrapped.result;
      } else {
        res = await fetchHomeJson(def.url);
      }
      if (!current() || card.ticket !== ticket) return null;
      if (res && res.error && res.error.aborted && !res.error.timedOut) return null;
      var model = def.normalize(res, lastGood);
      if (model.state === 'ready') {
        card.lastGood = model;
        card.lastGoodOwner = ownerKey;
        card.loadedAt = Date.now();
      }
      def.paint(model);
      return model;
    } catch (error) {
      if (!current() || card.ticket !== ticket) return null;
      var failModel = makeFailureModel('UNEXPECTED_ERROR', (error && error.message) || String(error), lastGood);
      def.paint(failModel);
      return failModel;
    } finally {
      if (card.ticket === ticket) card.inFlight = null;
    }
  };

  card.inFlight = exec();
  return card.inFlight;
}

function retryHomeCard(cardKey) {
  return refreshHomeCard(cardKey, { force: true });
}

// Item 21：登录态个人工作台异步加载（游客绝不发任何个人请求）
function loadHomeWorkbench() {
  var current = homeBegin();
  var snap = homeOwnerSnapshot();
  if (!snap.user) {
    if (typeof window.homePaintWorkbenchVisibility === 'function') {
      window.homePaintWorkbenchVisibility(false);
    }
    return Promise.resolve();
  }
  if (typeof window.homePaintWorkbenchVisibility === 'function') {
    window.homePaintWorkbenchVisibility(true);
  }
  if (typeof renderHomeHoldings === 'function') renderHomeHoldings();

  // 1) 今日关注：读本人未读数摘要（不改已读状态）
  var focusSlot = ensureWorkbenchState('focus');
  if (!focusSlot.inFlight) {
    var fTicket = ++focusSlot.ticket;
    focusSlot.inFlight = (async function () {
      try {
        var res = await fetchHomeJson('/api/notifications/unread-count');
        if (!current() || focusSlot.ticket !== fTicket) return;
        if (typeof window.homePaintWorkbenchFocus === 'function') window.homePaintWorkbenchFocus(res);
      } finally {
        if (focusSlot.ticket === fTicket) focusSlot.inFlight = null;
      }
    })();
  }

  // 2) 研究进度：读本人待复盘研究记录
  var resSlot = ensureWorkbenchState('research');
  if (!resSlot.inFlight) {
    var rTicket = ++resSlot.ticket;
    resSlot.inFlight = (async function () {
      try {
        var res = await fetchHomeJson('/api/research/entries?limit=5');
        if (!current() || resSlot.ticket !== rTicket) return;
        if (typeof window.homePaintWorkbenchResearch === 'function') window.homePaintWorkbenchResearch(res);
      } finally {
        if (resSlot.ticket === rTicket) resSlot.inFlight = null;
      }
    })();
  }

  // 3) 课程与作业：仅在拥有课程灰度权限时才请求
  var hasCoursesAccess = typeof ACCESS_POLICY !== 'undefined'
    && typeof ACCESS_POLICY.hasRequiredAction === 'function'
    && ACCESS_POLICY.hasRequiredAction('courses');
  if (hasCoursesAccess) {
    var crsSlot = ensureWorkbenchState('courses');
    if (!crsSlot.inFlight) {
      var cTicket = ++crsSlot.ticket;
      crsSlot.inFlight = (async function () {
        try {
          var res = await fetchHomeJson('/api/courses/my-homeworks');
          if (!current() || crsSlot.ticket !== cTicket) return;
          if (typeof window.homePaintWorkbenchCourses === 'function') window.homePaintWorkbenchCourses(res);
        } finally {
          if (crsSlot.ticket === cTicket) crsSlot.inFlight = null;
        }
      })();
    }
  } else if (typeof window.homePaintWorkbenchCourses === 'function') {
    window.homePaintWorkbenchCourses({ ok: false, skipped: true });
  }
  return Promise.resolve();
}

// 兼容原调度入口：独立并行发射两张周期卡，谁先到谁先画（绝不 Promise.all 互等）
async function loadHomeMarketCycles(options) {
  var current = homeBegin();
  var force = Boolean(options && options.force);
  homeMarketCyclesLoading = true;
  var p1 = refreshHomeCard('bondCycle', { force: force });
  var p2 = refreshHomeCard('marketCycle', { force: force });
  var settled = await Promise.all([p1, p2]);
  if (current()) {
    homeMarketCyclesLoading = false;
    homeMarketCyclesLoaded = Boolean(
      settled[0] && settled[0].state === 'ready'
      && settled[1] && settled[1].state === 'ready'
    );
  }
  return settled;
}

async function renderHomeArticles(options) {
  return refreshHomeCard('articles', options);
}

// 兼容原总入口：五张市场卡完全独立并发、先到先画；登录态额外加载个人工作台
async function loadHomeDashboard(options) {
  var current = homeBegin();
  var force = Boolean(options && options.force);
  if (typeof renderHomeHoldings === 'function') renderHomeHoldings();
  if (typeof window.homeApplyDashboardOrder === 'function') window.homeApplyDashboardOrder();
  homeDashboardLoading = true;
  loadHomeWorkbench();
  var pIndices = typeof loadMarketCycleIndices === 'function'
    ? loadMarketCycleIndices(force, { skipHistory: true })
    : Promise.resolve();
  var pArticles = refreshHomeCard('articles', { force: force });
  var pCycles = loadHomeMarketCycles({ force: force });
  var pIpo = refreshHomeCard('ipo', { force: force });
  var pBondRisk = refreshHomeCard('bondRisk', { force: force });
  await Promise.all([pIndices, pArticles, pCycles, pIpo, pBondRisk]);
  if (current()) homeDashboardLoading = false;
}

if (typeof window !== 'undefined') {
  window.refreshHomeCard = refreshHomeCard;
  window.retryHomeCard = retryHomeCard;
  window.loadHomeWorkbench = loadHomeWorkbench;
  window.homeNormalizeBondRisk = normalizeBondRiskResponse;
  window.homeNormalizeIpo = normalizeIpoResponse;
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('site:auth-changed', function () {
      homeBegin();
      loadHomeWorkbench();
    });
  }
}

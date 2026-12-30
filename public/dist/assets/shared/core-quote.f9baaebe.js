// shared/core-quote.js – 行情/代码输入/粘贴导入（原 core.js 拆分，全局作用域不变）
// ============================================================
// shared/core.js – 持仓管理共享逻辑
// 被 仓位管理.html (localStorage) 和 index.html (fetch API) 共用
// 
// 全局变量（由 HTML 脚本定义）:
//   data             – 当前账户持仓数据对象
//   currentAccount   – 当前账户名称
//   priceChangeMap   – 行情涨跌幅缓存
//   PRICE_CACHE      – 行情报价缓存
//   accounts         – 账户列表
// ============================================================

// ===================== 安全工具 =====================

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 3500);
}

// 安全设置提示文本：元素可能不存在（部分 hint 仅在部分录入区渲染），不存在则静默跳过，
// 避免对 null 赋值抛 TypeError 中断后续逻辑（如 onTradeCodeInput 中 fillQuote 前的类型提示）
function setHint(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

// ===================== 行情 API =====================

async function fetchQuoteFromServer(code) {
  try {
    const r = await window.holdingsQuoteApi.quote(code);
    if (r.ok) {
      const data = r.payload;
      // 即使 price 为 null（停牌/无行情），只要有 name 就返回（用于自动填充名称）
      if (data && (data.price || data.name)) return data;
    }
  } catch(e) {}
  return null;
}

async function fetchQuote(code, forceRefresh) {
  if (!code) return null;
  if (forceRefresh === undefined) forceRefresh = false;
  const key = code.trim().toUpperCase().replace(/\s/g, '');
  const now = Date.now();
  // 缓存30秒
  if (!forceRefresh && PRICE_CACHE[key] && (now - PRICE_CACHE[key].time < 30000))
    return PRICE_CACHE[key].data;

  // 特殊处理: 搜特退债
  if (key === '404002') {
    PRICE_CACHE[key] = {
      data: { price: null, name: '搜特退债', code: key, change: null },
      time: now
    };
    return PRICE_CACHE[key].data;
  }

  // 统一走服务端行情代理
  let result = await fetchQuoteFromServer(key);
  if (result) {
    PRICE_CACHE[key] = { data: result, time: now };
    // 有 price 正常返回；仅有 name（停牌等）也返回供自动填充名称
    if (result.price) return result;
    return { price: null, name: result.name || null, code: key, change: null };
  }
  return null;
}

async function fetchHKRate(realtime) {
  try {
    const r = await window.holdingsQuoteApi.hkRate(realtime);
    if (r.ok) {
      const d = (r.payload && typeof r.payload === 'object') ? r.payload : {};
      const rate = Number(d.rate);
      if (Number.isFinite(rate) && rate > 0) {
        // 保留来源、日期、是否更新中与是否已确认；不再只取数值，避免把兼容兜底值当已确认汇率。
        return {
          rate: rate,
          source: String(d.source || ''),
          rateDate: d.rateDate || null,
          fetchedAt: d.fetchedAt || null,
          realtime: d.realtime === true,
          updating: d.updating === true,
          confirmed: d.confirmed !== false,
          stale: d.stale === true,
        };
      }
    }
  } catch(e) {}
  return null;
}

// 交互等待预算：汇率等待超时只解除阻塞并返回最近确认值，不取消底层请求、不伪造新汇率。
function waitWithClientBudget(promise, budgetMs) {
  return new Promise(function (resolve) {
    var done = false;
    var timer = setTimeout(function () {
      if (!done) { done = true; resolve({ value: null, pending: true }); }
    }, budgetMs);
    promise.then(function (value) {
      if (done) return;
      done = true;
      if (typeof clearTimeout === 'function') clearTimeout(timer);
      resolve({ value: value == null ? null : value, pending: false });
    }, function () {
      if (done) return;
      done = true;
      if (typeof clearTimeout === 'function') clearTimeout(timer);
      resolve({ value: null, pending: false });
    });
  });
}

// 页面内所有账户共用一次汇率快照，避免切换账户时各自使用不同的账户旧汇率。
var unifiedHkRate = null;
var unifiedHkRatePromise = null;
// 页面级统一汇率快照：数值、业务日期、抓取时间、来源、确认状态必须作为一个整体比较与更新，
// 禁止只改数值不改日期（或反之）导致跨日/跨账户出现“新日期配旧汇率”。
var unifiedHkSnapshot = null;
var unifiedHkRateDate = '';
var unifiedHkRateFetchedAt = '';
// 汇率应用代次：越新的刷新拥有越大代次，迟到旧请求不得覆盖后续刷新确认的汇率。
var hkRateApplyCounter = 0;
var hkRateAppliedSeq = 0;

function parseHkRateTime(value) {
  if (!value) return NaN;
  var time = Date.parse(value);
  return Number.isFinite(time) ? time : NaN;
}

function toHkSnapshot(info) {
  if (!info) return null;
  var rate = Number(info.rate);
  if (!Number.isFinite(rate) || rate <= 0 || info.confirmed === false) return null;
  return {
    rate: rate,
    rateDate: info.rateDate ? String(info.rateDate).slice(0, 10) : '',
    fetchedAt: info.fetchedAt ? String(info.fetchedAt) : '',
    source: info.source ? String(info.source) : '',
    confirmed: true,
    stale: info.stale === true,
  };
}

function hkSnapshotFromData(dataObj) {
  if (!dataObj || !(Number(dataObj.hkRate) > 0)) return null;
  if (dataObj.hkRateConfirmed === false) return null;
  return {
    rate: Number(dataObj.hkRate),
    rateDate: dataObj.hkRateDate ? String(dataObj.hkRateDate).slice(0, 10) : '',
    fetchedAt: dataObj.hkRateFetchedAt ? String(dataObj.hkRateFetchedAt) : '',
    source: dataObj.hkRateSource ? String(dataObj.hkRateSource) : '',
    confirmed: true,
    stale: dataObj.hkRateStale === true,
  };
}

// 返回 >0 表示 a 更新，<0 表示 a 更旧，0 表示无法/无需区分（同一快照）。
function compareHkSnapshotFreshness(a, b) {
  if (!a && !b) return 0;
  if (!b) return 1;
  if (!a) return -1;
  if (a.rateDate && b.rateDate && a.rateDate !== b.rateDate) return a.rateDate > b.rateDate ? 1 : -1;
  if (a.rateDate && !b.rateDate) return 1;
  if (!a.rateDate && b.rateDate) return -1;
  var at = parseHkRateTime(a.fetchedAt);
  var bt = parseHkRateTime(b.fetchedAt);
  if (Number.isFinite(at) && Number.isFinite(bt) && at !== bt) return at > bt ? 1 : -1;
  return 0;
}

function applyHkSnapshotToData(dataObj, snap) {
  if (!dataObj || !snap) return;
  dataObj.hkRate = snap.rate;
  dataObj.hkRateConfirmed = snap.confirmed !== false;
  dataObj.hkRateDate = snap.rateDate || null;
  dataObj.hkRateFetchedAt = snap.fetchedAt || null;
  if (snap.source) dataObj.hkRateSource = snap.source;
  dataObj.hkRateStale = snap.stale === true;
}

function applyHkSnapshotToUnified(snap) {
  if (!snap) return;
  unifiedHkSnapshot = {
    rate: snap.rate,
    rateDate: snap.rateDate || '',
    fetchedAt: snap.fetchedAt || '',
    source: snap.source || '',
    confirmed: true,
    stale: snap.stale === true,
  };
  unifiedHkRate = snap.rate;
  unifiedHkRatePromise = Promise.resolve(snap.rate);
  unifiedHkRateDate = unifiedHkSnapshot.rateDate;
  unifiedHkRateFetchedAt = unifiedHkSnapshot.fetchedAt;
}

function currentUnifiedHkSnapshot() {
  if (unifiedHkSnapshot) return unifiedHkSnapshot;
  if (Number(unifiedHkRate) > 0) {
    return {
      rate: Number(unifiedHkRate),
      rateDate: unifiedHkRateDate || '',
      fetchedAt: unifiedHkRateFetchedAt || '',
      source: '',
      confirmed: true,
      stale: false,
    };
  }
  return null;
}

// 统一新旧判断：日期更旧，或同日期但抓取时间更早的汇率都不得覆盖已确认的较新值。
function isHkRateNotOlder(info) {
  var snap = toHkSnapshot(info);
  if (!snap) return false;
  var current = currentUnifiedHkSnapshot();
  if (!current && typeof data !== 'undefined' && data) current = hkSnapshotFromData(data);
  if (!current) return true;
  return compareHkSnapshotFreshness(snap, current) >= 0;
}

// 唯一应用入口：普通响应、迟到响应与统一读取都必须经此更新 data 与统一缓存，避免两处汇率不一致。
function applyConfirmedHkRate(info, options) {
  var snap = toHkSnapshot(info);
  if (!snap) return false;
  var opts = options || {};
  if (typeof opts.seq === 'number' && opts.seq < hkRateAppliedSeq) return false;
  var current = currentUnifiedHkSnapshot();
  if (!current && typeof data !== 'undefined' && data) current = hkSnapshotFromData(data);
  if (current && compareHkSnapshotFreshness(snap, current) < 0) return false;
  if (typeof data !== 'undefined' && data) applyHkSnapshotToData(data, snap);
  applyHkSnapshotToUnified(snap);
  if (typeof opts.seq === 'number') hkRateAppliedSeq = Math.max(hkRateAppliedSeq, opts.seq);
  return true;
}

// 完整账户/摘要读取携带的服务端汇率快照（数值+日期+抓取时间+来源+确认状态）整套采纳：
// 服务端比页面缓存更新 → 覆盖统一缓存与 data；页面缓存更新 → 把缓存整套应用到 data；绝不允许混搭字段。
function adoptServerHkSnapshot(payload) {
  if (!payload || typeof payload !== 'object') return null;
  var confirmed = payload.hkRateConfirmed !== false;
  if (!confirmed) {
    if (typeof data !== 'undefined' && data) {
      data.hkRateConfirmed = false;
      data.hkRateDate = payload.hkRateDate || null;
      data.hkRateFetchedAt = payload.hkRateFetchedAt || null;
      if (payload.hkRateSource) data.hkRateSource = payload.hkRateSource;
    }
    return null;
  }
  var serverSnap = toHkSnapshot({
    rate: payload.hkRate,
    rateDate: payload.hkRateDate,
    fetchedAt: payload.hkRateFetchedAt,
    source: payload.hkRateSource,
    confirmed: true,
    stale: false,
  });
  if (!serverSnap) return null;
  var current = currentUnifiedHkSnapshot();
  if (current && compareHkSnapshotFreshness(serverSnap, current) < 0) {
    // 页面已确认的汇率比本次完整数据更新：整套保留较新快照，不能把旧数值/日期混进 data。
    if (typeof data !== 'undefined' && data) applyHkSnapshotToData(data, current);
    return current.rate;
  }
  if (typeof data !== 'undefined' && data) applyHkSnapshotToData(data, serverSnap);
  applyHkSnapshotToUnified(serverSnap);
  return serverSnap.rate;
}

async function fetchUnifiedHKRate() {
  if (unifiedHkRate != null && unifiedHkRate > 0) return unifiedHkRate;
  if (!unifiedHkRatePromise) {
    var hasHK = typeof data !== 'undefined' && data && Array.isArray(data.positions)
      && data.positions.some(function (p) { return p.subtype === '港股'; });
    var realtime = hasHK && typeof isHkMarketTradingNow === 'function' && isHkMarketTradingNow();
    unifiedHkRatePromise = fetchHKRate(realtime).then(function (info) {
      var snap = toHkSnapshot(info);
      if (snap) {
        var current = currentUnifiedHkSnapshot();
        if (!current || compareHkSnapshotFreshness(snap, current) >= 0) {
          applyHkSnapshotToUnified(snap);
        }
      }
      return unifiedHkRate;
    }).catch(function () { return unifiedHkRate; });
  }
  return unifiedHkRatePromise;
}

// 行情与净值异步链路绑定账户、登录身份及切换代次，丢弃迟到响应。
function captureHoldingsRefreshScope() {
  return { account: currentAccount, dataRef: data,
    user: typeof username === 'string' ? username : '',
    identity: typeof accountIdentity === 'string' ? accountIdentity : '',
    generation: typeof captureSmartImportScope === 'function' ? captureSmartImportScope() : null };
}
// 重读账户成功后 data 会被整体替换成服务端返回的新对象，此时不能再按“同一个 data 引用”判断；
// 仍必须绑定账户、登录身份与导入代次，避免把别的账户/已被取代的刷新结果写回页面。
function isHoldingsRefreshScopeSameAccount(scope) {
  return !!scope && scope.account === currentAccount &&
    scope.user === (typeof username === 'string' ? username : '') &&
    scope.identity === (typeof accountIdentity === 'string' ? accountIdentity : '') &&
    (!scope.generation || (typeof isSmartImportScopeCurrent === 'function' && isSmartImportScopeCurrent(scope.generation)));
}

// 第八轮：汇率/估值发生更新后，已加载的派生业绩（收益区净值走势等）可能落后于最新汇率，
// 下一次持仓读取必须回退完整账户拿到服务端重算后的业绩，不能继续保留旧业绩。
function markDerivedHistoryStaleForValuation() {
  if (typeof data === 'undefined' || !data) return;
  var hasDerived = (Array.isArray(data.performanceHistory) && data.performanceHistory.length > 0)
    || (Array.isArray(data.navHistory) && data.navHistory.length > 0);
  if (hasDerived) data._performanceHistoryStale = true;
}

function isHoldingsRefreshScopeCurrent(scope) {
  return !!scope && scope.account === currentAccount && scope.dataRef === data &&
    scope.user === (typeof username === 'string' ? username : '') &&
    scope.identity === (typeof accountIdentity === 'string' ? accountIdentity : '') &&
    (!scope.generation || (typeof isSmartImportScopeCurrent === 'function' && isSmartImportScopeCurrent(scope.generation)));
}

async function refreshAllPrices(marketsToRefresh, operationScope) {
  const scope = operationScope || captureHoldingsRefreshScope();
  const current = () => isHoldingsRefreshScopeCurrent(scope);
  if (!current()) return { ok: false, stale: true };
  window._priceSaveError = null;
  var allowedMarkets = Array.isArray(marketsToRefresh) ? new Set(marketsToRefresh) : null;
  const requestedPositions = data.positions.filter(function (position) {
    return !allowedMarkets || allowedMarkets.has(marketForPosition(position));
  });
  const codes = [...new Set(requestedPositions.map(p => p.code).filter(Boolean))];
  if (codes.length === 0) {
    showToast('没有持仓需要刷新');
    return {
      ok: true,
      skipped: true,
      status: 'ok',
      refreshed: false,
      stale: false,
      fxBlocked: false,
      valuationBlocked: false,
      partial: false,
      okCount: 0,
      reusedCount: 0,
      failCount: 0,
      failedCodes: [],
      navSaved: false,
      navError: null,
    };
  }
  if (typeof refreshMarketStateSnapshot === 'function') await refreshMarketStateSnapshot();
  if (!current()) return { ok: false, stale: true };
  var today = todayCN();
  showToast('正在获取 ' + codes.length + ' 只行情...');
  let ok = 0, reused = 0, fail = 0;
  var reusedCodes = new Set();
  // 统一估值后总资产只由服务端计算：刷新过程不再维护“刷新前系统持仓值”这类本地基准。
  // 12.3 A：港股交易时段刷新时，汇率读取与批量行情并行启动，不再串在行情之后阻塞；
  // 交互最多等待 1.5 秒，超时先用最近确认值并提示“汇率更新中”。
  var rateStartedAt = Date.now();
  var rateAttempt = ++hkRateApplyCounter;
  var hasHK = requestedPositions.some(function (p) { return marketForPosition(p) === 'HK'; });
  var realtimeHk = hasHK && typeof isHkRealtimeRefreshAllowed === 'function' && isHkRealtimeRefreshAllowed();
  // 只按需要请求汇率：纯 A 股/非港股刷新不再发起并等待港币汇率。
  var hkRatePromise = hasHK ? fetchHKRate(realtimeHk).catch(function () { return null; }) : Promise.resolve(null);
  // F-03：行情本身很慢时也要在启动后 1.5 秒内给出汇率等待提示，而不是等行情流程走到汇率那一步才提示。
  var rateNoticeShown = false;
  var ratePromptTimer = null;
  var showRateWaitNotice = function () {
    if (rateNoticeShown) return;
    rateNoticeShown = true;
    showToast('汇率更新中，暂用最近确认值');
  };
  if (hasHK) {
    ratePromptTimer = setTimeout(function () {
      if (current()) showRateWaitNotice();
    }, Math.max(0, 1500 - (Date.now() - rateStartedAt)));
    hkRatePromise.then(function () {
      if (ratePromptTimer && typeof clearTimeout === 'function') { clearTimeout(ratePromptTimer); ratePromptTimer = null; }
    }, function () {
      if (ratePromptTimer && typeof clearTimeout === 'function') { clearTimeout(ratePromptTimer); ratePromptTimer = null; }
    });
  }

  // 批量拉取行情（A股走Tushare实时，港股走腾讯）
  // 页面刷新只允许一次批量请求；批量异常时最多再做一次同样的批量重试，
  // 禁止退化成“批量失败后逐只请求”的 N+1 模式。
  const fetchQuoteBatch = async function (batchCodes) {
    if (!batchCodes.length) return {};
    try {
      const rr = await window.holdingsQuoteApi.quotes(batchCodes);
      if (rr.ok) return rr.payload || {};
    } catch (e) {}
    return {};
  };
  let allQuotes = await fetchQuoteBatch(codes);
  if (!current()) return { ok: false, stale: true };
  const retryCodes = codes.filter(function (code) {
    // 搜特退债是已知退市标的，无实时价格，不应触发无意义的二次请求。
    return code !== '404002' && (!allQuotes[code] || !(Number(allQuotes[code].price) > 0));
  });
  if (retryCodes.length) {
    const retryQuotes = await fetchQuoteBatch(retryCodes);
    if (!current()) return { ok: false, stale: true };
    Object.keys(retryQuotes).forEach(function (code) { allQuotes[code] = retryQuotes[code]; });
  }

  // 港股交易时段请求实时汇率；非交易时段只读最近一次已落库值。汇率请求与批量行情并行，
  // 等待上限从本轮刷新启动时刻起算（行情/重试耗掉的份额计入 1.5 秒总预算），超时后保留最近确认值并标明更新中。
  var hkRateOutcome = hasHK
    ? await waitWithClientBudget(hkRatePromise, Math.max(0, 1500 - (Date.now() - rateStartedAt)))
    : { value: null, pending: false };
  if (!current()) return { ok: false, stale: true };
  var hkInfo = hkRateOutcome.value;
  var hkRatePending = hkRateOutcome.pending === true;
  var hkRateConfirmed = !!(hkInfo && hkInfo.rate > 0 && hkInfo.confirmed !== false);
  if (hasHK) {
    if (hkRateConfirmed) {
      data.hkRateUpdating = hkRatePending || hkInfo.updating === true;
    } else {
      data.hkRateUpdating = hkRatePending;
    }
    if (hkRateConfirmed) {
      // 普通响应同样必须经统一新旧判断：服务端返回更旧日期/更早抓取的汇率不得覆盖已确认的较新值。
      var rateApplied = applyConfirmedHkRate(hkInfo, { seq: rateAttempt, pending: hkRatePending });
      if (!rateApplied) {
        data.hkRateUpdating = false;
      } else if (hkRatePending || hkInfo.updating) {
        showRateWaitNotice();
      } else if (hkInfo.stale) {
        showToast('汇率日期为 ' + (hkInfo.rateDate || '未知') + '，请留意跨日汇率');
      }
    } else {
      // 未取得已确认汇率：不写 0.868 冒充，只标记未确认并沿用账户已有展示值，稍后不保存今日净值。
      data.hkRateConfirmed = false;
      data.hkRateDate = null;
      if (hkRatePending) showRateWaitNotice();
      else showToast('汇率未确认，暂用最近值且不保存今日净值');
    }
    // 迟到结果：仅当前账户/身份/刷新代次仍一致、且不比已确认汇率更旧时才应用；只重新读取确认值，不重复写净值。
    if (hkRatePending) {
      hkRatePromise.then(function (late) {
        if (!late || !(late.rate > 0) || late.confirmed === false) return;
        if (rateAttempt <= hkRateAppliedSeq) return; // 后续刷新已经确认了更新汇率，旧请求不得回退缓存
        if (!isHoldingsRefreshScopeSameAccount(scope)) return;
        // 迟到的旧汇率同样走统一新旧判断，且 data 与统一缓存一并更新。
        if (!applyConfirmedHkRate(late, { seq: rateAttempt, pending: false })) return;
        if (typeof data !== 'undefined' && data) data.hkRateUpdating = false;
        // 新汇率会改变当前估值与派生业绩：标记业绩需重读，持仓精简读取会回退完整账户同步权威业绩。
        markDerivedHistoryStaleForValuation();
        var reloadFn = typeof loadHoldingsData === 'function' ? loadHoldingsData
          : (typeof loadData === 'function' ? loadData : null);
        if (reloadFn) {
          var targetAccount = currentAccount;
          var inflightOwner = (typeof username === 'string' ? username : '') + '|' + (typeof accountIdentity === 'string' ? accountIdentity : '');
          // F-03（第五轮）：若当前已有在途持仓读取（它可能基于旧汇率或旧缓存生成了旧估值），
          // 必须等它结束后再发起一次新的读取，不能复用已经生成的旧估值；随后重绘确保卡片使用服务端确认结果。
          var pendingHoldings = (typeof _holdingsInflight !== 'undefined' && _holdingsInflight
            && _holdingsInflight.account === targetAccount && _holdingsInflight.owner === inflightOwner)
            ? Promise.resolve(_holdingsInflight.promise).catch(function () {})
            : Promise.resolve();
          pendingHoldings.then(function () {
            if (!isHoldingsRefreshScopeSameAccount(scope)) return null;
            markDerivedHistoryStaleForValuation();
            return Promise.resolve(reloadFn(currentAccount));
          }).then(function () {
            if (!isHoldingsRefreshScopeSameAccount(scope)) return;
            if (typeof data !== 'undefined' && data) data.hkRateUpdating = false;
            // renderAll 已包含统计与收益曲线绘制，存在时只调用一次，避免重复计算。
            if (typeof renderAll === 'function') renderAll();
            else {
              if (typeof renderStats === 'function') renderStats();
              if (typeof renderReturnsChart === 'function') renderReturnsChart();
            }
          }).catch(function () {});
        }
      });
    }
  }
  
  // 并发请求，每次10只
  const concurrency = 10;
  var validatedPriceQuotes = new Map();
  for (let i = 0; i < codes.length; i += concurrency) {
    const batch = codes.slice(i, i + concurrency);
    const results = await Promise.all(batch.map(async (c) => {
      return allQuotes[c] || null;
    }));
    if (!current()) return { ok: false, stale: true };
    results.forEach((result, idx) => {
      const c = batch[idx];
      const matchingPositions = data.positions.filter(p => p.code === c);
      const pos = matchingPositions[0];
      if (pos) {
        if (result && result.price) {
          var market = marketForPosition(pos);
          var marketState = marketStateSnapshot && marketStateSnapshot.markets && marketStateSnapshot.markets[market];
          var quoteDate = quoteDateCN(result.quote_time);
          var quoteIsToday = quoteDate === today;
          var marketOpenToday = marketState && marketState.businessDate === today && marketState.status === 'open';
          // 市场休市或日历未知时，不用旧行情覆盖页面上的最新价格；开市时只采纳当日行情。
          // 统一估值：浏览器只负责“取到报价并让服务端落缓存”，不把报价写进持仓、也不重算资产。
          if (marketOpenToday && quoteIsToday) {
            priceChangeMap[c] = result.change;
            validatedPriceQuotes.set(c, { price: result.price, name: result.name || pos.name || '', quote_time: result.quote_time, quote_currency: market === 'HK' ? 'HKD' : 'CNY' });
            ok++;
          } else if (marketState && marketState.businessDate === today && marketState.status !== 'open' && quoteDate && quoteDate <= today) {
            // 休市或日历未知时，手动刷新仍可读取最近有效价，但不伪装成今日涨跌或收盘价。
            priceChangeMap[c] = null;
            reused++;
            reusedCodes.add(c);
          } else {
            priceChangeMap[c] = null;
            fail++;
          }
        } else {
          if (c === '404002') priceChangeMap['404002'] = null;
          if (!pos.type) {
            const rec = recognizeCode(c);
            if (rec) { pos.type = rec.type; pos.subtype = rec.subtype; }
          }
          fail++;
        }
        if (!pos.type) {
          const rec = recognizeCode(c);
          if (rec) { pos.type = rec.type; pos.subtype = rec.subtype; }
        }
      }
    });
  }
  // 保存涨跌幅到数据文件，页面刷新后自动恢复
  data.changes = {}; Object.keys(priceChangeMap).forEach(function(k) { data.changes[k] = priceChangeMap[k]; });
  // 统一估值合同（2026-11-15）：刷新期间保留上一批正式结果，
  // 不用临时网络报价重算并替换总资产；报价已由服务端行情接口落共享缓存，
  // 这里直接整批重读服务端统一估值，再记录当日净值并重绘。
  let refreshed = false;
  if (typeof loadHoldingsData === 'function') {
    try {
      await loadHoldingsData(currentAccount);
    } catch (holdingsError) {
      if (!isHoldingsRefreshScopeSameAccount(scope)) return { ok: false, stale: true };
      // F-12：持仓读取失败必须停止后续净值保存、重绘与成功提示，不能静默当作刷新成功。
      var holdMsg = (holdingsError && holdingsError.message) || '持仓数据读取失败';
      showToast('持仓数据读取失败：' + holdMsg + '，本次未保存净值');
      return { ok: false, error: holdMsg };
    }
    if (!isHoldingsRefreshScopeSameAccount(scope)) return { ok: false, stale: true };
    refreshed = true;
  } else if (typeof loadData === 'function') {
    await loadData(currentAccount);
    if (!isHoldingsRefreshScopeSameAccount(scope)) return { ok: false, stale: true };
    refreshed = true;
  }
  // 未确认汇率或估值明确不完整时不自动提交净值：避免确定性 409，前端明确提示缺口原因。
  var fxBlocked = hasHK && typeof data !== 'undefined' && data && (
    data.hkRateConfirmed === false
    || (data.valuation && data.valuation.complete === false
      && Array.isArray(data.valuation.reasonCodes) && data.valuation.reasonCodes.indexOf('fx_rate_fallback') >= 0));
  var valuationBlocked = !fxBlocked && typeof data !== 'undefined' && data
    && data.valuation && data.valuation.complete === false;
  var valuationBlockReasons = valuationBlocked && Array.isArray(data.valuation.reasonCodes)
    ? data.valuation.reasonCodes.join('、') : '';
  // 估值确认后先绘制持仓/统计/曲线，再把净值保存作为独立步骤执行，避免净值计算拖住界面更新。
  // renderAll 内部已负责 renderStats/renderReturnsChart；只有缺少总渲染入口的旧环境才回退单独调用，避免重复绘制。
  if (refreshed) {
    if (typeof renderAll === 'function') renderAll();
    else {
      if (typeof renderStats === 'function') renderStats();
      if (typeof renderReturnsChart === 'function') renderReturnsChart();
    }
  }
  // 指数对比线由 Worker 的 index_recent 任务增量入库，页面只读取账户数据快照。
  const failedCodes = codes.filter(c => fail > 0 && !validatedPriceQuotes.has(c) && !reusedCodes.has(c));
  if (fxBlocked) {
    showToast('行情已刷新；汇率未确认，今日净值暂不保存' + (data && data.hkRateUpdating ? '（汇率更新中）' : ''));
  } else if (valuationBlocked) {
    showToast('行情已刷新；估值基准不完整' + (valuationBlockReasons ? '（' + valuationBlockReasons + '）' : '') + '，今日净值暂不自动保存');
  } else if (failedCodes.length > 0 || reused > 0) {
    showToast('行情刷新: ' + ok + ' 只当日行情, ' + reused + ' 只旧价或日期未确认, ' + fail + ' 只未取得当日行情: ' +
      failedCodes.slice(0, 6).join(',') +
      (failedCodes.length > 6 ? '...' : '') +
      (hasHK && data && data.hkRateUpdating ? '；汇率更新中，暂用最近确认值' : ''));
  } else {
    showToast('行情刷新完成: ' + ok + ' 只已取得当日行情' +
      (hasHK && data && data.hkRateUpdating ? '；汇率更新中，暂用最近确认值' : ''));
  }
  // 净值保存独立一步：结果只影响净值与业绩，不撤销已绘制的确认估值。
  // recordNav() 返回 undefined 时表示未返回显式结果，不得乐观记为已保存（用 null 区分）。
  var navSaved = false;
  var navError = null;
  if (refreshed && typeof recordNav === 'function' && !fxBlocked && !valuationBlocked) {
    try {
      var navRes = await recordNav();
      if (navRes && navRes.ok === true) navSaved = true;
      else if (navRes && navRes.ok === false) {
        navSaved = false;
        navError = navRes.error || '净值保存未完成';
      } else {
        navSaved = null;
      }
    } catch (navErr) {
      navSaved = false;
      navError = (navErr && navErr.message) || String(navErr || '净值保存失败');
    }
  }
  var refreshStatus = 'ok';
  if (!refreshed) refreshStatus = 'error';
  else if (fxBlocked || valuationBlocked) refreshStatus = 'valuation_incomplete';
  else if (codes.length > 0 && ok === 0 && fail > 0 && reused === 0) refreshStatus = 'error';
  else if (failedCodes.length > 0 || reused > 0) refreshStatus = 'partial';
  var incompleteMarkets = [];
  if (failedCodes.length > 0 || reused > 0) {
    var seenIncomplete = {};
    failedCodes.forEach(function (code) {
      var posMatch = requestedPositions.find(function (p) { return p.code === code; });
      if (posMatch) seenIncomplete[marketForPosition(posMatch)] = true;
    });
    reusedCodes.forEach(function (code) {
      var posMatch = requestedPositions.find(function (p) { return p.code === code; });
      if (posMatch) seenIncomplete[marketForPosition(posMatch)] = true;
    });
    incompleteMarkets = Object.keys(seenIncomplete);
  }
  return {
    ok: refreshStatus === 'ok' || refreshStatus === 'partial',
    status: refreshStatus,
    refreshed: refreshed,
    stale: false,
    fxBlocked: Boolean(fxBlocked),
    valuationBlocked: Boolean(valuationBlocked),
    partial: refreshStatus === 'partial',
    okCount: ok,
    reusedCount: reused,
    failCount: fail,
    failedCodes: failedCodes,
    incompleteMarkets: incompleteMarkets,
    navSaved: navSaved,
    navError: navError,
  };
}

/**
 * 完整刷新：拉行情 + 反推现金 + 保存 + 重渲染
 * 供"刷新按钮/F5/自动刷新"统一调用
 */
var _priceRefreshInFlight = null;
var _priceRefreshScope = null;

async function doRefresh(marketsToRefresh) {
  // 2026-12-28 Item 01 修复：loadHoldingsData 会替换 data 对象引用；
  // 同一轮刷新期间按「同账户+同身份」合并重复点击，不能因 data 引用变化提前放行并发刷新与重复写净值。
  if (_priceRefreshInFlight && isHoldingsRefreshScopeSameAccount(_priceRefreshScope)) return _priceRefreshInFlight;
  const scope = captureHoldingsRefreshScope();
  const refreshStart = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  let perfReported = false;
  const emitRefreshPerf = function (timings, outcome) {
    if (perfReported) return;
    perfReported = true;
    if (typeof window !== 'undefined' && window.SiteTelemetry && typeof window.SiteTelemetry.trackPerf === 'function') {
      window.SiteTelemetry.trackPerf('holdings_refresh', timings, {
        page_key: 'holdings.dashboard',
        module: 'holdings',
        entry: 'refresh',
        outcome: outcome,
      });
    }
  };
  const run = refreshAllPrices(marketsToRefresh, scope);
  _priceRefreshScope = scope;
  _priceRefreshInFlight = run;
  try {
    const res = await run;
    const doneAt = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const elapsed = Math.max(0, doneAt - refreshStart);
    if (res && res.ok && !res.stale && !res.valuationBlocked && !res.fxBlocked && !res.partial) {
      emitRefreshPerf({ intent_to_fresh: elapsed }, 'ok');
    } else if (res && res.stale) {
      emitRefreshPerf({ request_to_response: elapsed }, 'aborted');
    } else if (res && (res.valuationBlocked || res.fxBlocked || res.partial)) {
      emitRefreshPerf({ request_to_response: elapsed }, 'stale');
    } else {
      emitRefreshPerf({ request_to_response: elapsed }, 'error');
    }
    return res;
  } catch (err) {
    const doneAt = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const errMsg = String((err && err.message) || '').toLowerCase();
    const errOutcome = (err && (err.aborted || err.name === 'AbortError'))
      ? 'aborted'
      : (err && (err.code === 'TIMEOUT' || err.name === 'TimeoutError' || /timeout|超时/.test(errMsg)) ? 'timeout' : 'error');
    emitRefreshPerf({ request_to_response: Math.max(0, doneAt - refreshStart) }, errOutcome);
    throw err;
  } finally {
    if (_priceRefreshInFlight === run) { _priceRefreshInFlight = null; _priceRefreshScope = null; }
  }
}

function shanghaiClockNumber() {
  var parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date());
  var p = Object.fromEntries(parts.map(function (item) { return [item.type, item.value]; }));
  return Number(p.hour) * 100 + Number(p.minute);
}

function isChinaTradingDayNow() {
  var day = new Date(todayCN() + 'T00:00:00Z').getUTCDay();
  return day >= 1 && day <= 5 && !isCnHoliday(todayCN());
}

function isAfterHoldingMarketClose() {
  var states = holdingMarketStates();
  var markets = Object.keys(states);
  var knownMarkets = markets.filter(function (market) {
    var state = states[market];
    return state && state.businessDate === todayCN() && state.status !== 'unknown';
  });
  var openMarkets = knownMarkets.filter(function (market) { return states[market].status === 'open'; });
  return openMarkets.length > 0 && openMarkets.every(function (market) {
    return states[market].isAfterMarketClose === true;
  }) && !knownMarkets.some(function (market) { return states[market].isTradingNow === true; });
}

function autoQuoteRefreshDoneToday(market) {
  var today = todayCN();
  if (data && data._autoQuoteRefreshDates && data._autoQuoteRefreshDates[market] === today) return true;
  try { return localStorage.getItem('_autoQuoteRefresh_' + currentAccount + '_' + market) === today; } catch (e) { return false; }
}

function markAutoQuoteRefreshDoneToday(markets) {
  var today = todayCN();
  if (!data._autoQuoteRefreshDates) data._autoQuoteRefreshDates = {};
  (markets || []).forEach(function (market) {
    data._autoQuoteRefreshDates[market] = today;
    try { localStorage.setItem('_autoQuoteRefresh_' + currentAccount + '_' + market, today); } catch (e) {}
  });
}

// 自动行情规则：交易时段允许刷新；最终收盘后当天只刷新一次；周末/节假日不刷新。
async function doAutoRefresh() {
  const scope = captureHoldingsRefreshScope();
  if (!data || !Array.isArray(data.positions) || !data.positions.length) {
    return { ok: true, skipped: true, reason: 'market_closed' };
  }
  if (typeof refreshMarketStateSnapshot === 'function') await refreshMarketStateSnapshot();
  if (!isHoldingsRefreshScopeCurrent(scope)) return { ok: false, stale: true };
  var states = holdingMarketStates();
  var markets = Object.keys(states);
  var today = todayCN();
  var hasUnknownMarket = !markets.length || markets.some(function (market) {
    return !states[market] || states[market].businessDate !== today || states[market].status === 'unknown';
  });
  var openMarkets = markets.filter(function (market) {
    return states[market] && states[market].businessDate === today && states[market].status === 'open';
  });
  var tradingMarkets = openMarkets.filter(function (market) { return states[market].isTradingNow === true; });
  var marketOpen = tradingMarkets.length > 0;
  var afterClose = isAfterHoldingMarketClose();
  var heldMarkets = new Set();
  data.positions.forEach(function (pos) {
    if (pos && typeof marketForPosition === 'function') {
      var pm = marketForPosition(pos);
      if (pm) heldMarkets.add(pm);
    }
  });
  var afterCloseMarkets = afterClose ? openMarkets.filter(function (market) {
    if (heldMarkets.size > 0 && !heldMarkets.has(market)) return false;
    return !autoQuoteRefreshDoneToday(market);
  }) : [];
  if (!marketOpen && afterCloseMarkets.length === 0) {
    // 市场状态到齐后重绘已有数据，使休市零值立即显示；不采集行情。
    if (typeof renderStats === 'function') renderStats();
    if (typeof renderPositionsTable === 'function') {
      renderPositionsTable('positions-table');
      renderPositionsTable('topn-table');
    }
    return { ok: true, skipped: true, reason: hasUnknownMarket ? 'market_calendar_unknown' : 'market_closed' };
  }
  var refreshMarkets = marketOpen ? tradingMarkets : afterCloseMarkets;
  var result = await doRefresh(refreshMarkets);
  // doRefresh 成功后 loadData 会整体替换 data 对象，这里不能再要求同一个 data 引用，
  // 否则每次成功刷新都被判成过期，“今日已刷新”永远记不上、定时器反复触发。
  if (!isHoldingsRefreshScopeSameAccount(scope)) return { ok: false, stale: true };
  if (afterClose && result && result.ok === true && !result.skipped && !result.stale && !result.valuationBlocked && !result.fxBlocked) {
    var incompleteSet = {};
    var hasUnattributedPartial = false;
    if (Array.isArray(result.incompleteMarkets) && result.incompleteMarkets.length) {
      result.incompleteMarkets.forEach(function (m) { incompleteSet[m] = true; });
    } else if (Array.isArray(result.failedCodes) && result.failedCodes.length) {
      result.failedCodes.forEach(function (code) {
        var posMatch = data && Array.isArray(data.positions) ? data.positions.find(function (p) { return p.code === code; }) : null;
        if (posMatch && typeof marketForPosition === 'function') incompleteSet[marketForPosition(posMatch)] = true;
        else hasUnattributedPartial = true;
      });
    } else if (result.partial === true || result.failCount > 0 || result.reusedCount > 0) {
      hasUnattributedPartial = true;
    }
    var completedMarkets = hasUnattributedPartial
      ? []
      : refreshMarkets.filter(function (m) {
          if (heldMarkets.size > 0 && !heldMarkets.has(m)) return false;
          return !incompleteSet[m];
        });
    if (completedMarkets.length) markAutoQuoteRefreshDoneToday(completedMarkets);
  }
  return result;
}

// ===================== 代码输入处理 =====================

let codeInputTimer = null;

function onCodeInput(code) {
  clearTimeout(codeInputTimer);
  if (code.length < 4) return;
  codeInputTimer = setTimeout(async () => {
    const rec = recognizeCode(code);
    if (rec) {
      document.getElementById('quick-type').value = rec.type;
      document.getElementById('quick-subtype').value = rec.subtype;
    }
    const quote = await fetchQuote(code);
    if (quote) {
      document.getElementById('quick-name').value = quote.name || '';
      document.getElementById('quick-price').value = quote.price
        ? '¥' + quote.price.toFixed(3) : '获取中...';
      setHint('quick-name-hint', '已获取');
      document.getElementById('quick-price').readOnly = false;
    }
    document.getElementById('quick-detail').style.display = 'grid';
    calcQuick();
  }, 500);
}

function onTradeCodeInput(code) {
  clearTimeout(codeInputTimer);
  if (code.length < 4) return;
  codeInputTimer = setTimeout(async () => {
    try {
      const rec = recognizeCode(code);
      if (rec) {
        document.getElementById('trade-type').value = rec.type;
        const mktEl = document.getElementById('trade-market');
        if (mktEl) mktEl.value = rec.market || '';
        document.getElementById('trade-subtype').value = rec.subtype;
        if (typeof updateTradeCurrencyLabels === 'function') updateTradeCurrencyLabels(rec.subtype, rec.market);
        setHint('trade-type-hint', rec.type);
        setHint('trade-subtype-hint', rec.subtype);
        // 华泰上交所债券：显示数量单位提示
        if (typeof updateQtyHint === 'function') updateQtyHint(code);
      } else {
        if (typeof updateQtyHint === 'function') updateQtyHint(null);
      }
      console.log('[onTradeCodeInput] 正在获取行情:', code);
      const quote = await fetchQuote(code);
      console.log('[onTradeCodeInput] 行情结果:', JSON.stringify(quote));
      if (quote) {
        document.getElementById('trade-name').value = quote.name || '';
        setHint('trade-name-hint', '已获取');
        if (!document.getElementById('trade-price').value) {
          document.getElementById('trade-price').value = quote.price || '';
          // 价格被自动填入后，若数量也已填写则重新计算费用
          if (typeof autoCalcTrade === 'function') autoCalcTrade();
        }
      } else {
        console.warn('[onTradeCodeInput] 未获取到行情数据, code=', code);
      }
    } catch(e) {
      console.error('[onTradeCodeInput] 异常:', e);
    }
  }, 500);
}

function onModalCodeInput(code) {
  clearTimeout(codeInputTimer);
  if (code.length < 4) return;
  codeInputTimer = setTimeout(async () => {
    const rec = recognizeCode(code);
    if (rec) {
      document.getElementById('modal-type').value = rec.type;
      const mktEl = document.getElementById('modal-market');
      if (mktEl) mktEl.value = rec.market || '';
      document.getElementById('modal-subtype').value = rec.subtype;
      setHint('modal-type-hint', '自动: ' + rec.type);
      setHint('modal-subtype-hint', '自动: ' + rec.subtype);
    }
    const quote = await fetchQuote(code);
    if (quote) {
      document.getElementById('modal-name').value = quote.name || '';
      document.getElementById('modal-price').value = quote.price || '';
      setHint('modal-price-hint', '实时: ¥' + quote.price.toFixed(3));
    }
  }, 500);
}

var nameInputTimer = null;

function applyResolvedSecurityToForm(prefix, item) {
  if (!item) return;
  var codeEl = document.getElementById(prefix + '-code');
  var nameEl = document.getElementById(prefix + '-name');
  var typeEl = document.getElementById(prefix + '-type');
  var mktEl = document.getElementById(prefix + '-market');
  var subEl = document.getElementById(prefix + '-subtype');
  var suggestEl = document.getElementById(prefix + '-name-suggest');
  if (codeEl) codeEl.value = item.code || '';
  if (nameEl && item.name) nameEl.value = item.name;
  if (typeEl && item.type) typeEl.value = item.type;
  if (mktEl) mktEl.value = item.marketLabel || '';
  if (subEl && item.subtype) subEl.value = item.subtype;
  if (suggestEl) { suggestEl.hidden = true; suggestEl.innerHTML = ''; }
  if (prefix === 'trade') {
    if (typeof updateTradeCurrencyLabels === 'function') updateTradeCurrencyLabels(item.subtype, item.marketLabel);
    if (typeof updateQtyHint === 'function') updateQtyHint(item.code);
    if (typeof fetchQuote === 'function' && item.code) {
      fetchQuote(item.code).then(function (quote) {
        if (!quote) return;
        var priceEl = document.getElementById('trade-price');
        if (priceEl && !priceEl.value && quote.price) {
          priceEl.value = quote.price;
          if (typeof autoCalcTrade === 'function') autoCalcTrade();
        }
      }).catch(function () {});
    }
  } else if (prefix === 'modal' && typeof fetchQuote === 'function' && item.code) {
    fetchQuote(item.code).then(function (quote) {
      if (!quote) return;
      var priceEl = document.getElementById('modal-price');
      if (priceEl && !priceEl.value && quote.price) priceEl.value = quote.price;
    }).catch(function () {});
  }
}

function renderSecurityNameSuggestions(prefix, items, ambiguous) {
  var box = document.getElementById(prefix + '-name-suggest');
  if (!box) return;
  if (!items || !items.length) {
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  var header = ambiguous
    ? '<div class="sec-suggest-tip">名称同时对应多个市场，请选择港股或 A 股：</div>'
    : '';
  box.innerHTML = header + items.map(function (it, idx) {
    var badges = [];
    if (it.marketLabel) badges.push(it.marketLabel);
    if (it.isHkConnect) badges.push('港股通');
    else if (it.subtype && it.subtype !== '股票') badges.push(it.subtype);
    return '<button type="button" class="sec-suggest-item" data-idx="' + idx + '">' +
      '<span class="sec-suggest-name">' + escapeHtml(it.name) + '</span>' +
      '<span class="sec-suggest-code">' + escapeHtml(it.code) + '</span>' +
      '<span class="sec-suggest-badge">' + escapeHtml(badges.join(' · ')) + '</span>' +
    '</button>';
  }).join('');
  box.hidden = false;
  box.querySelectorAll('.sec-suggest-item').forEach(function (btn) {
    btn.onclick = function () {
      var idx = Number(btn.getAttribute('data-idx'));
      applyResolvedSecurityToForm(prefix, items[idx]);
    };
  });
}

function triggerSecurityNameResolve(prefix, rawName) {
  clearTimeout(nameInputTimer);
  var q = String(rawName || '').trim();
  var box = document.getElementById(prefix + '-name-suggest');
  if (q.length < 2) {
    if (box) { box.hidden = true; box.innerHTML = ''; }
    return;
  }
  nameInputTimer = setTimeout(async function () {
    try {
      var res = await window.siteApi.get('/api/securities/resolve-name?q=' + encodeURIComponent(q));
      if (!res || !res.ok || !res.payload) return;
      var payload = res.payload;
      if (payload.matched && !payload.ambiguous) {
        applyResolvedSecurityToForm(prefix, payload.matched);
        return;
      }
      renderSecurityNameSuggestions(prefix, payload.items || [], !!payload.ambiguous);
    } catch (_) {}
  }, 300);
}

function onTradeNameInput(val) { triggerSecurityNameResolve('trade', val); }
function onModalNameInput(val) { triggerSecurityNameResolve('modal', val); }

function calcQuick() {
  const price = parseFloat(document.getElementById('quick-price').value.replace('¥', '')) || 0;
  const qty = parseInt(document.getElementById('quick-qty').value) || 0;
  const mv = price * qty;
  document.getElementById('quick-mv').value = mv > 0
    ? fmt(mv).replace('¥', '')
    : '-';
}

async function addQuickPosition() {
  const code = classifyCode.normalizeCode(document.getElementById('quick-code').value.trim());
  const name = document.getElementById('quick-name').value.trim();
  var qty = parseInt(document.getElementById('quick-qty').value);
  const priceVal = document.getElementById('quick-price').value.replace('¥', '').trim();
  const price = parseFloat(priceVal);
  const type = document.getElementById('quick-type').value;
  const subtype = document.getElementById('quick-subtype').value;

  // 华泰/招商证券上交所债券：手→张自动转换
  if (typeof normalizeQuantity === 'function') qty = normalizeQuantity(qty, code);

  if (!code || !qty || qty <= 0) { showToast('请填写代码和数量'); return; }
  if (isNaN(price) || price <= 0) { showToast('请输入有效价格（可手动填写）'); return; }

  // 阶段二-6：快速添加走 position-events，服务端统一事务写持仓+交易
  // 幂等键：event.id 前端生成，重复点击/网络重试不会新增第二条（2026-08-04 修复）
  try {
    var r = await window.holdingsQuoteApi.addPosition(currentAccount, dataVersion,
      { id: uid(), code, name, direction: 'open', price: price, quantity: qty, type, subtype, date: todayCN(), note: '快速添加' });
    var j = r.payload;
    if (!r.ok) { showToast(j.error || '添加失败'); return; }
    if (j.data) refreshDataFromServer(j.data);
    renderAll();
  } catch(e) { showToast('添加失败：' + (e.message || e)); return; }

  showToast('已添加 ' + (name || code) + ' ' + qty + (subtype === '可转债' ? '张' : '股'));

  document.getElementById('quick-code').value = '';
  document.getElementById('quick-name').value = '';
  document.getElementById('quick-qty').value = '';
  document.getElementById('quick-price').value = '';
  document.getElementById('quick-type').value = '';
  document.getElementById('quick-subtype').value = '';
  document.getElementById('quick-mv').value = '';
  document.getElementById('quick-detail').style.display = 'none';
  setHint('quick-name-hint', '自动获取');
}

// ===================== 粘贴导入 =====================

function pasteImport() {
  document.getElementById('paste-import-area').style.display = 'block';
}

async function executePasteImport() {
  const raw = document.getElementById('paste-input').value.trim();
  if (!raw) { showToast('请粘贴数据'); return; }
  const lines = raw.split('\n').map(l => l.trim()).filter(Boolean);
  const events = [];
  let skipped = 0, noPrice = 0;
  for (const line of lines) {
    const parts = line.split(/\s+/);
    if (parts.length < 3) { skipped++; continue; }
    const code = parts[0].replace(/[.](SH|SZ|HK|US)$/i, '');
    const type = parts[1] === '债权' ? '债权' : '股权';
    const recognized = recognizeCode(code);
    const subtype = parts[2] || (type === '股权' ? (recognized ? recognized.subtype : '深市') : type === '现金' ? '现金' : '可转债');
    const qty = parseInt(parts[3]) || 0;
    if (qty <= 0) { skipped++; continue; }
    if (data.positions.some(p => p.code === code)) { skipped++; continue; }
    // 价格：优先第5列显式填写，否则拉行情兜底（期初建仓价格必须>0，后端会拒绝 0 价）
    let price = parseFloat(parts[4]);
    if (!price || price <= 0) {
      try {
        const q = await fetchQuote(code);
        if (q && q.price && q.price > 0) price = q.price;
      } catch(e) {}
    }
    if (!price || price <= 0) { noPrice++; continue; }
    events.push({
      id: uid(), // 幂等键：网络重试/重复点击不会重复导入（2026-08-04 修复）
      code, name: '', direction: 'open', price: price, quantity: qty,
      type, subtype, date: todayCN(), note: '粘贴导入'
    });
  }
  if (events.length === 0) {
    let msg = '没有可导入的持仓';
    if (skipped) msg += '（' + skipped + ' 只格式错误/重复）';
    if (noPrice) msg += '（' + noPrice + ' 只无法获取价格）';
    showToast(msg);
    return;
  }
  try {
    var r = await window.holdingsQuoteApi.addPositions(currentAccount, dataVersion, events);
    var j = r.payload;
    if (!r.ok) { showToast(j.error || '导入失败'); return; }
    if (j.data) refreshDataFromServer(j.data);
    renderAll();
    document.getElementById('paste-import-area').style.display = 'none';
    let msg = '已导入 ' + events.length + ' 只' + (skipped > 0 ? '，' + skipped + ' 只跳过' : '') + (noPrice > 0 ? '，' + noPrice + ' 只无价格未导入' : '');
    showToast(msg);
    doRefresh();
  } catch(e) { showToast('导入失败：' + (e.message || e)); }
}

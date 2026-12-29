'use strict';

// 选股实时筛选缓存（纳入 64 MiB 公共读预算）、并发信号量与增量证券重算辅助（2026-12-28 Items 10 & 11）
const { normalizeQueryConcurrency, normalizeReadOnlyWorkMem } = require('../../db/transaction');
const { publicReadCache } = require('../../db/publicReadCache');
const { DATASET_REVISION_KEYS } = require('../../domain/datasetRevisionKeys');

const SCREEN_PUBLIC_CACHE_NS = 'stock_selection:realtime';
publicReadCache.bindDatasetToNamespaces(DATASET_REVISION_KEYS.STOCK_SELECTION_INPUTS_CN, [SCREEN_PUBLIC_CACHE_NS]);
publicReadCache.bindDatasetToNamespaces(DATASET_REVISION_KEYS.STOCK_SELECTION_INPUTS_HK, [SCREEN_PUBLIC_CACHE_NS]);

// ===== 实时筛选：开关、并发、SQL 超时与分区水位 LRU 缓存（方案 4.6） =====
const SCREEN_PARTITION_DATASETS = Object.freeze({
  CN: ['stock_master', 'stock_daily', 'stock_valuation', 'stock_financial_reports', 'stock_suspend_calendar', 'stock_adj_factor', 'stock_selection_inputs_cn'],
  HK: ['stock_master', 'stock_daily', 'stock_valuation', 'stock_financial_reports', 'hk_trade_calendar', 'hk_trade_rules', 'position_close_bars_hk', 'stock_selection_inputs_hk'],
});

function realtimeSelectionEnabled() {
  const raw = process.env.STOCK_SELECTION_REALTIME;
  return String(raw === undefined || raw === null || raw === '' ? '1' : raw).trim() !== '0';
}

function legacySelectionSlotsEnabled() {
  return String(process.env.STOCK_SELECTION_LEGACY_SLOTS || '0').trim() === '1';
}

function screenStatementTimeoutMs() {
  const value = Number(process.env.SCREEN_STATEMENT_TIMEOUT_MS || 15000);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 15000;
}

function screenMaxConcurrent() {
  const value = Number(process.env.MAX_CONCURRENT_SCREEN_COMPUTE || 2);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 2;
}

function screenWaitMs() {
  const value = Number(process.env.SCREEN_WAIT_MS || 25000);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 25000;
}

/** 实时只读计算内部并发（默认 4，仅接受 1～4 整数）；仅作用于 Web 实时筛选执行器。 */
function screenQueryConcurrency() {
  return normalizeQueryConcurrency(process.env.SCREEN_QUERY_CONCURRENCY, 4);
}

/** 实时只读事务局部 work_mem；默认空，仅接受 1～32MB，其他值关闭。 */
function screenLocalWorkMem() {
  return normalizeReadOnlyWorkMem(process.env.SCREEN_LOCAL_WORK_MEM);
}

/** 实时筛选多阶段精确漏斗开关（默认开启，置 0 可回退全市场一次取数做对照/紧急回退）。 */
function screenFunnelEnabled() {
  const raw = process.env.SCREEN_FUNNEL_ENABLED;
  return String(raw === undefined || raw === null || raw === '' ? '1' : raw).trim() !== '0';
}

/** 触发多阶段漏斗的最小候选池规模（默认 50，避免极小样本反复分段取数；测试可显式传 0/1）。 */
function screenFunnelMinUniverse() {
  const raw = process.env.SCREEN_FUNNEL_MIN_UNIVERSE;
  if (raw === undefined || raw === null || raw === '') return 50;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 50;
}

function screenCacheTtlMs() {
  const value = Number(process.env.SCREEN_CACHE_TTL_MS || 5 * 60 * 1000);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 5 * 60 * 1000;
}

function screenCacheMaxKeys() {
  const value = Number(process.env.SCREEN_CACHE_MAX_KEYS || 20);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 20;
}

/** Web 进程低优先级实时筛选预热开关：默认开启（测试环境自动关闭，设 SCREEN_PREWARM_ENABLED=0 可停用）。 */
function screenPrewarmEnabled() {
  if (process.env.NODE_ENV === 'test') return false;
  if (!realtimeSelectionEnabled()) return false;
  const raw = process.env.SCREEN_PREWARM_ENABLED;
  return String(raw === undefined || raw === null || raw === '' ? '1' : raw).trim() !== '0';
}

function screenPrewarmIntervalMs() {
  const explicit = Number(process.env.SCREEN_PREWARM_INTERVAL_MS);
  if (Number.isFinite(explicit) && explicit >= 60 * 1000) return Math.floor(explicit);
  return Math.max(60 * 1000, Math.min(Math.floor(screenCacheTtlMs() * 0.6), 15 * 60 * 1000));
}

function screenOverloadedError() {
  const error = new Error('实时筛选计算繁忙，请稍后重试');
  error.status = 503;
  error.code = 'STOCK_SELECTION_SCREEN_BUSY';
  return error;
}

function screenDisabledError() {
  const error = new Error('实时筛选接口已停用，请使用历史归档快照');
  error.status = 503;
  error.code = 'STOCK_SELECTION_REALTIME_DISABLED';
  return error;
}

const screenComputeState = { active: 0, waiters: [] };

function releaseScreenComputeSlot() {
  const next = screenComputeState.waiters.shift();
  if (next) {
    if (next.timer) clearTimeout(next.timer);
    next.resolve();
    return;
  }
  screenComputeState.active = Math.max(0, screenComputeState.active - 1);
}

function acquireScreenComputeSlot({ maxConcurrent = screenMaxConcurrent(), waitMs = screenWaitMs() } = {}) {
  const limit = Math.max(1, Number(maxConcurrent) || 1);
  if (screenComputeState.active < limit) {
    screenComputeState.active += 1;
    return Promise.resolve(releaseScreenComputeSlot);
  }
  return new Promise((resolve, reject) => {
    const waiter = { resolve: null, reject: null, timer: null };
    const grant = () => {
      if (waiter.timer) clearTimeout(waiter.timer);
      // 槽位由 releaseScreenComputeSlot 直接移交，active 保持不变。
      // 必须调用外层 Promise 的 resolve，不能误调 waiter.resolve（后者指向 grant 自身会导致栈溢出并泄漏槽位）。
      resolve(releaseScreenComputeSlot);
    };
    waiter.resolve = grant;
    waiter.reject = reject;
    waiter.timer = setTimeout(() => {
      const index = screenComputeState.waiters.indexOf(waiter);
      if (index >= 0) screenComputeState.waiters.splice(index, 1);
      reject(screenOverloadedError());
    }, Math.max(1, Number(waitMs) || 1));
    if (waiter.timer.unref) waiter.timer.unref();
    screenComputeState.waiters.push(waiter);
  });
}

// 2026-12-29 F-04：彻底删除第二份本地 Map，所有选股实时缓存与基座缓存统一收归 publicReadCache
// 单一存储、单一 64 MiB 字节估算、单一 LRU 淘汰与单一命名空间失效通道，杜绝绕过失效或绕过预算。
const SCREEN_BASE_CACHE_NS = 'stock_selection:base';
publicReadCache.bindDatasetToNamespaces(DATASET_REVISION_KEYS.STOCK_SELECTION_INPUTS_CN, [SCREEN_PUBLIC_CACHE_NS, SCREEN_BASE_CACHE_NS]);
publicReadCache.bindDatasetToNamespaces(DATASET_REVISION_KEYS.STOCK_SELECTION_INPUTS_HK, [SCREEN_PUBLIC_CACHE_NS, SCREEN_BASE_CACHE_NS]);

const screenInflight = new Map();

function readUnifiedScreenCache(key) {
  const fromPublic = publicReadCache.get(SCREEN_PUBLIC_CACHE_NS, key, key);
  return fromPublic && fromPublic.value ? fromPublic.value : null;
}

function writeUnifiedScreenCache(key, entry) {
  return publicReadCache.set(SCREEN_PUBLIC_CACHE_NS, key, entry, {
    versionTag: key,
    ttlMs: screenCacheTtlMs(),
  });
}

function readSelectionBaseCache(market, strategyCode, asOfDate) {
  const baseKey = `${market}:${strategyCode}:${asOfDate}`;
  const hit = publicReadCache.get(SCREEN_BASE_CACHE_NS, baseKey);
  return hit && hit.value ? hit.value : null;
}

function writeSelectionBaseCache(market, strategyCode, asOfDate, payload) {
  const baseKey = `${market}:${strategyCode}:${asOfDate}`;
  return publicReadCache.set(SCREEN_BASE_CACHE_NS, baseKey, payload, {
    versionTag: String((payload && payload.watermark) || baseKey),
    ttlMs: screenCacheTtlMs(),
  });
}

function clearUnifiedScreenCache() {
  screenInflight.clear();
  publicReadCache.invalidateNamespace(SCREEN_PUBLIC_CACHE_NS);
  publicReadCache.invalidateNamespace(SCREEN_BASE_CACHE_NS);
}

// 兼容既有单测对 screenCache.clear() / get() / has() / delete() 的访问，全部代理到唯一公共读缓存，不持有任何副本地图
const screenCache = {
  get(key) { return readUnifiedScreenCache(key); },
  has(key) { return readUnifiedScreenCache(key) != null; },
  set(key, entry) { writeUnifiedScreenCache(key, entry); return screenCache; },
  delete(key) {
    // 清除指定键所在的命名空间（保持强一致性）
    publicReadCache.invalidateNamespace(SCREEN_PUBLIC_CACHE_NS);
    return Boolean(key);
  },
  clear() { clearUnifiedScreenCache(); },
  get size() {
    const stats = publicReadCache.getStats();
    return Number(stats && stats.entryCount) || 0;
  },
};

function pruneScreenCache() {
  // 过期清理与 LRU 淘汰已完全由 publicReadCache 统一承担
}

// 2026-12-28 Item 10 + 2026-12-29 F-06：受影响证券增量补丁——兼容 camelCase (instrumentId) 与 snake_case (instrument_id)，
// 支持 removedCodes（退市/删除/不再符合候选池过滤条件），随后对全体重新裁决排名与行业计数。
function idOfEvaluated(item) {
  if (!item) return null;
  const raw = item.instrumentId !== undefined ? item.instrumentId : item.instrument_id;
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function mergeIncrementalEvaluated(baseEvaluated = [], changedEvaluated = [], { rankFn, sortFn, removedCodes = [] } = {}) {
  const updatedById = new Map();
  const updatedCodes = new Set();
  for (const item of changedEvaluated || []) {
    const id = idOfEvaluated(item);
    if (id != null) updatedById.set(id, item);
    if (item && item.code) updatedCodes.add(String(item.code).trim().toUpperCase());
  }
  const removedSet = new Set(
    (removedCodes || [])
      .map((c) => String(c || '').trim().toUpperCase())
      .filter((c) => c && !updatedCodes.has(c)),
  );
  const merged = [];
  const seen = new Set();
  for (const item of baseEvaluated || []) {
    const id = idOfEvaluated(item);
    const code = item && item.code ? String(item.code).trim().toUpperCase() : '';
    if (code && removedSet.has(code)) continue;
    if (id != null && updatedById.has(id)) {
      merged.push(updatedById.get(id));
      seen.add(id);
    } else if (code && updatedCodes.has(code)) {
      // 同一代码若 instrument_id 变更，跳过旧行等待新行追加
      continue;
    } else {
      merged.push(item);
      if (id != null) seen.add(id);
    }
  }
  for (const [id, item] of updatedById.entries()) {
    if (!seen.has(id)) merged.push(item);
  }
  if (typeof rankFn === 'function') return rankFn(merged);
  if (typeof sortFn === 'function') return merged.slice().sort(sortFn);
  return merged;
}

module.exports = {
  SCREEN_PUBLIC_CACHE_NS,
  SCREEN_BASE_CACHE_NS,
  SCREEN_PARTITION_DATASETS,
  realtimeSelectionEnabled,
  legacySelectionSlotsEnabled,
  screenStatementTimeoutMs,
  screenMaxConcurrent,
  screenWaitMs,
  screenQueryConcurrency,
  screenLocalWorkMem,
  screenFunnelEnabled,
  screenFunnelMinUniverse,
  screenCacheTtlMs,
  screenCacheMaxKeys,
  screenPrewarmEnabled,
  screenPrewarmIntervalMs,
  screenComputeState,
  screenDisabledError,
  acquireScreenComputeSlot,
  releaseScreenComputeSlot,
  screenCache,
  screenInflight,
  pruneScreenCache,
  readScreenCache: readUnifiedScreenCache,
  writeScreenCache: writeUnifiedScreenCache,
  readSelectionBaseCache,
  writeSelectionBaseCache,
  clearUnifiedScreenCache,
  mergeIncrementalEvaluated,
};

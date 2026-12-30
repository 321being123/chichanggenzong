'use strict';

// 统一公共读有界缓存与跨进程失效协调（2026-12-28 全站提速方案 12.8）
// 1. 总字节上限默认 64 MiB（按 V8 堆放大系数核算，序列化副本单计），条目数双限 LRU；
// 2. 严格禁止缓存账户/私有/用户权限数据；
// 3. 同键并发单飞合并 + 读前/读后版本复核 + 最多 1 次有界重试 + 防过期持有者覆盖；
// 4. Redis pub/sub 仅作跨进程失效加速，丢消息/重启/落后时由 PG 版本向量权威裁决。

function getRedisConfig() {
  try {
    return require('../config');
  } catch (_) {
    return { redis: null, redisUsable: () => false };
  }
}

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024; // 64 MiB 硬上限
const HARD_CEILING_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 512;
const DEFAULT_HEAP_EXPANSION_FACTOR = 2.5;
const DEFAULT_MAX_CONCURRENT_BUILDS = 8;
const INVALIDATION_CHANNEL = 'portfolio:public_cache:invalidate';
const FORBIDDEN_NAMESPACE_RE = /(?:^|[:_-])(account|private|user|session|auth|admin|personal)(?:$|[:_-])/i;

function clampMaxBytes(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_MAX_BYTES;
  return Math.min(Math.floor(n), HARD_CEILING_BYTES);
}

// 2026-12-29 F-04：递归深遍历容器字节估算器（完整计入 Map / Set / Array / TypedArray / Buffer /
// Date / 嵌套对象及共享引用去重，杜绝 JSON.stringify 把含 1 MiB 数据的 Map 误估为 64 B）。
function measureValueBytes(value, seen, state) {
  if (value == null) return 8;
  const type = typeof value;
  if (type === 'boolean') return 4;
  if (type === 'number') return 8;
  if (type === 'bigint') return 16;
  if (type === 'string') return Buffer.byteLength(value, 'utf8') * 2 + 40;
  if (type === 'symbol' || type === 'function') return 64;

  if (Buffer.isBuffer(value)) return value.length + 48;
  if (value instanceof ArrayBuffer) return value.byteLength + 48;
  if (ArrayBuffer.isView(value)) return value.byteLength + 48;
  if (value instanceof Date) return 48;
  if (value instanceof RegExp) return (value.source ? value.source.length * 2 : 0) + 64;

  if (seen.has(value)) return 8;
  seen.add(value);

  // 保护极大深层对象遍历耗时，同时给出保守估计避免低估
  state.nodes += 1;
  if (state.nodes > state.maxNodes) return 128;

  if (Array.isArray(value)) {
    let sum = 48 + value.length * 8;
    for (let i = 0; i < value.length; i += 1) {
      sum += measureValueBytes(value[i], seen, state);
      if (state.nodes > state.maxNodes) {
        const remaining = value.length - i - 1;
        if (remaining > 0) sum += remaining * 128;
        break;
      }
    }
    return sum;
  }

  if (value instanceof Map) {
    let sum = 64 + value.size * 32;
    let walked = 0;
    for (const [k, v] of value.entries()) {
      sum += measureValueBytes(k, seen, state) + measureValueBytes(v, seen, state);
      walked += 1;
      if (state.nodes > state.maxNodes) {
        const remaining = value.size - walked;
        if (remaining > 0) sum += remaining * 256;
        break;
      }
    }
    return sum;
  }

  if (value instanceof Set) {
    let sum = 64 + value.size * 24;
    let walked = 0;
    for (const v of value.values()) {
      sum += measureValueBytes(v, seen, state);
      walked += 1;
      if (state.nodes > state.maxNodes) {
        const remaining = value.size - walked;
        if (remaining > 0) sum += remaining * 128;
        break;
      }
    }
    return sum;
  }

  const keys = Object.keys(value);
  let sum = 64 + keys.length * 16;
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    sum += Buffer.byteLength(k, 'utf8') * 2 + measureValueBytes(value[k], seen, state);
    if (state.nodes > state.maxNodes) {
      const remaining = keys.length - i - 1;
      if (remaining > 0) sum += remaining * 128;
      break;
    }
  }
  return sum;
}

function estimatePayloadBytes(value, serializedCopy, heapFactor = DEFAULT_HEAP_EXPANSION_FACTOR) {
  let rawBytes = 0;
  if (Buffer.isBuffer(value)) {
    rawBytes = value.length;
  } else if (typeof value === 'string') {
    rawBytes = Buffer.byteLength(value, 'utf8') * 2;
  } else if (value != null) {
    const measured = measureValueBytes(value, new WeakSet(), { nodes: 0, maxNodes: 200000 });
    rawBytes = Math.ceil(measured * Math.max(1, Number(heapFactor) || 1));
  }
  let serializedBytes = 0;
  if (Buffer.isBuffer(serializedCopy)) {
    serializedBytes = serializedCopy.length;
  } else if (typeof serializedCopy === 'string') {
    serializedBytes = Buffer.byteLength(serializedCopy, 'utf8') * 2;
  }
  return Math.max(64, rawBytes + serializedBytes);
}

function assertPublicNamespace(namespace) {
  const ns = String(namespace || '').trim();
  if (!ns) throw new Error('publicReadCache namespace 不能为空');
  if (FORBIDDEN_NAMESPACE_RE.test(ns)) {
    throw new Error(`禁止将私有/账户/权限命名空间写入公共读缓存：${ns}`);
  }
  return ns;
}

function createPublicReadCache(options = {}) {
  const maxBytes = clampMaxBytes(options.maxBytes || process.env.PUBLIC_READ_CACHE_MAX_BYTES);
  const maxEntries = Math.max(1, Number(options.maxEntries || process.env.PUBLIC_READ_CACHE_MAX_ENTRIES || DEFAULT_MAX_ENTRIES));
  const maxItemBytes = Math.max(
    1024,
    Math.min(
      Number(options.maxItemBytes || Math.floor(maxBytes * 0.25)),
      maxBytes,
    ),
  );
  const heapFactor = Number(options.heapFactor || DEFAULT_HEAP_EXPANSION_FACTOR);
  const maxConcurrentBuilds = Math.max(
    1,
    Number(options.maxConcurrentBuilds || process.env.PUBLIC_READ_CACHE_MAX_CONCURRENT_BUILDS || DEFAULT_MAX_CONCURRENT_BUILDS),
  );

  // Map 保持插入/访问顺序，最先遍历到的键是最久未用的 LRU 项
  const entries = new Map();
  const inflight = new Map();
  const datasetToNamespaces = new Map();
  const invalidationListeners = new Set();
  const namespaceVersions = new Map(); // 本地失效代次（收到 Redis 或进程内失效时自增）

  let totalBytes = 0;
  let peakBytes = 0;
  let hits = 0;
  let misses = 0;
  let evictions = 0;
  let oversizedBypass = 0;
  let staleDiscards = 0;
  let activeBuilds = 0;
  let peakConcurrentBuilds = 0;
  const buildWaiters = [];

  function acquireBuildSlot() {
    if (activeBuilds < maxConcurrentBuilds) {
      activeBuilds += 1;
      if (activeBuilds > peakConcurrentBuilds) peakConcurrentBuilds = activeBuilds;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      buildWaiters.push(resolve);
    });
  }

  function releaseBuildSlot() {
    if (buildWaiters.length > 0) {
      const next = buildWaiters.shift();
      if (activeBuilds > peakConcurrentBuilds) peakConcurrentBuilds = activeBuilds;
      next();
      return;
    }
    activeBuilds = Math.max(0, activeBuilds - 1);
  }

  function fullKeyOf(namespace, key) {
    return `${namespace}::${key}`;
  }

  function removeEntry(fullKey, isEviction = false) {
    const existing = entries.get(fullKey);
    if (!existing) return false;
    entries.delete(fullKey);
    totalBytes = Math.max(0, totalBytes - existing.bytes);
    if (isEviction) evictions += 1;
    return true;
  }

  function evictIfNeeded(neededBytes) {
    while (entries.size > 0 && (totalBytes + neededBytes > maxBytes || entries.size >= maxEntries)) {
      const oldestKey = entries.keys().next().value;
      removeEntry(oldestKey, true);
    }
  }

  function get(namespace, key, expectedVersionTag = null) {
    const ns = assertPublicNamespace(namespace);
    const fk = fullKeyOf(ns, key);
    const entry = entries.get(fk);
    if (!entry) {
      misses += 1;
      return null;
    }
    if (expectedVersionTag != null && entry.versionTag !== String(expectedVersionTag)) {
      misses += 1;
      return null;
    }
    if (entry.expiresAt != null && Date.now() >= entry.expiresAt) {
      removeEntry(fk, false);
      misses += 1;
      return null;
    }
    // 刷新 LRU 位置
    entries.delete(fk);
    entry.lastAccessAt = Date.now();
    entries.set(fk, entry);
    hits += 1;
    return entry;
  }

  function set(namespace, key, value, meta = {}) {
    const ns = assertPublicNamespace(namespace);
    const fk = fullKeyOf(ns, key);
    const versionTag = meta.versionTag != null ? String(meta.versionTag) : '';
    const serializedCopy = meta.serializedCopy !== undefined ? meta.serializedCopy : null;
    const bytes = Number.isFinite(Number(meta.bytes)) && Number(meta.bytes) > 0
      ? Math.ceil(Number(meta.bytes))
      : estimatePayloadBytes(value, serializedCopy, heapFactor);

    const effectiveMaxItemBytes = Number.isFinite(Number(meta.maxItemBytes)) && Number(meta.maxItemBytes) > 0
      ? Math.min(Math.floor(Number(meta.maxItemBytes)), maxBytes)
      : maxItemBytes;
    if (bytes > effectiveMaxItemBytes) {
      oversizedBypass += 1;
      return { stored: false, reason: 'oversized', bytes };
    }

    // 防止过期持有者用旧代次覆盖新失效状态
    const currentNsGen = namespaceVersions.get(ns) || 0;
    if (meta.expectedNamespaceGen != null && meta.expectedNamespaceGen !== currentNsGen) {
      staleDiscards += 1;
      return { stored: false, reason: 'stale_generation', bytes };
    }

    if (entries.has(fk)) removeEntry(fk, false);
    evictIfNeeded(bytes);

    if (totalBytes + bytes > maxBytes) {
      oversizedBypass += 1;
      return { stored: false, reason: 'capacity_exceeded', bytes };
    }

    const ttlMs = Number(meta.ttlMs || 0);
    const entry = {
      namespace: ns,
      key: String(key),
      versionTag,
      value,
      serializedCopy,
      etag: meta.etag || null,
      bytes,
      createdAt: Date.now(),
      lastAccessAt: Date.now(),
      expiresAt: ttlMs > 0 ? Date.now() + ttlMs : null,
    };
    entries.set(fk, entry);
    totalBytes += bytes;
    if (totalBytes > peakBytes) peakBytes = totalBytes;
    return { stored: true, bytes, entry };
  }

  function invalidateNamespace(namespace) {
    const ns = assertPublicNamespace(namespace);
    namespaceVersions.set(ns, (namespaceVersions.get(ns) || 0) + 1);
    const prefix = `${ns}::`;
    let removed = 0;
    for (const fk of Array.from(entries.keys())) {
      if (fk.startsWith(prefix)) {
        removeEntry(fk, false);
        removed += 1;
      }
    }
    return removed;
  }

  function bindDatasetToNamespaces(datasetKey, namespaces = []) {
    const dk = String(datasetKey || '').trim();
    if (!dk) return;
    if (!datasetToNamespaces.has(dk)) datasetToNamespaces.set(dk, new Set());
    const setRef = datasetToNamespaces.get(dk);
    for (const ns of namespaces) {
      setRef.add(assertPublicNamespace(ns));
    }
  }

  function handleLocalInvalidation(datasetKeys = [], meta = {}) {
    const keys = Array.isArray(datasetKeys) ? datasetKeys : [datasetKeys];
    let removed = 0;
    for (const dk of keys) {
      const namespaces = datasetToNamespaces.get(String(dk || '').trim());
      if (namespaces) {
        for (const ns of namespaces) {
          removed += invalidateNamespace(ns);
        }
      }
    }
    for (const fn of invalidationListeners) {
      try { fn(keys, meta); } catch (_) {}
    }
    return removed;
  }

  function reclaim(targetFreeBytes = Math.floor(maxBytes * 0.25)) {
    const target = Math.max(0, Number(targetFreeBytes) || 0);
    const desiredMax = Math.max(0, maxBytes - target);
    let freed = 0;
    while (entries.size > 0 && totalBytes > desiredMax) {
      const oldestKey = entries.keys().next().value;
      const e = entries.get(oldestKey);
      freed += e ? e.bytes : 0;
      removeEntry(oldestKey, true);
    }
    return freed;
  }

  // 同键单飞 + 读前/读后版本复核 + 有界 1 次重试
  async function getOrBuild({
    namespace,
    key,
    versionTag,
    readVersion = null,
    build,
    ttlMs = 0,
    bypassCache = false,
    serializeCopy = null,
    maxRetries = 1,
  }) {
    const ns = assertPublicNamespace(namespace);
    const resolvedVersion = versionTag != null
      ? String(versionTag)
      : (typeof readVersion === 'function' ? String(await readVersion()) : '');

    if (!bypassCache) {
      const cached = get(ns, key, resolvedVersion);
      if (cached) {
        return { value: cached.value, serializedCopy: cached.serializedCopy, versionTag: cached.versionTag, cacheHit: true };
      }
    }

    const nsGen = namespaceVersions.get(ns) || 0;
    const inflightKey = `${ns}::${nsGen}::${key}::${resolvedVersion}`;
    if (!bypassCache && inflight.has(inflightKey)) {
      const shared = await inflight.get(inflightKey);
      return { ...shared, cacheHit: false, coalesced: true };
    }

    const runBuild = async () => {
      await acquireBuildSlot();
      try {
        let attempt = 0;
        let currentVersion = resolvedVersion;
        while (true) {
          const nsGenBefore = namespaceVersions.get(ns) || 0;
          const value = await build({ versionTag: currentVersion, attempt });
          let verifiedVersion = currentVersion;
          let versionReadFailed = false;
          if (typeof readVersion === 'function') {
            try {
              const post = await readVersion();
              if (post == null || String(post).trim() === '') {
                versionReadFailed = true;
              } else {
                verifiedVersion = String(post);
              }
            } catch (_) {
              versionReadFailed = true;
            }
          }
          if (versionReadFailed) {
            // F-05：读后版本不可确认时禁止落入缓存，且不得返回已认证版本标签
            staleDiscards += 1;
            return {
              value,
              serializedCopy: null,
              versionTag: null,
              builtVersionTag: currentVersion || null,
              latestVersionTag: null,
              cacheHit: false,
              versionDrifted: true,
              versionUnverified: true,
            };
          }
          if (verifiedVersion !== currentVersion) {
            staleDiscards += 1;
            if (attempt < maxRetries) {
              attempt += 1;
              currentVersion = verifiedVersion;
              continue;
            }
            // F-05：连续漂移耗尽重试——严禁用新版本标签给旧构建结果贴标，versionTag 置 null 阻止下游二次缓存或 304
            return {
              value,
              serializedCopy: null,
              versionTag: null,
              builtVersionTag: currentVersion,
              latestVersionTag: verifiedVersion,
              cacheHit: false,
              versionDrifted: true,
            };
          }
          // F-04 第二轮：构建期间（含排队等待槽位期间）命名空间被作废时，既不落入缓存，也不向调用方返回已认证 versionTag
          const nsGenAfter = namespaceVersions.get(ns) || 0;
          if (!bypassCache && (nsGenBefore !== nsGen || nsGenAfter !== nsGen)) {
            staleDiscards += 1;
            return {
              value,
              serializedCopy: null,
              versionTag: null,
              builtVersionTag: currentVersion || null,
              latestVersionTag: null,
              cacheHit: false,
              versionDrifted: true,
              invalidatedDuringBuild: true,
            };
          }
          const copy = typeof serializeCopy === 'function' ? serializeCopy(value) : null;
          if (!bypassCache && verifiedVersion) {
            set(ns, key, value, {
              versionTag: verifiedVersion,
              serializedCopy: copy,
              ttlMs,
              expectedNamespaceGen: nsGenBefore,
            });
          }
          return { value, serializedCopy: copy, versionTag: verifiedVersion, cacheHit: false, versionDrifted: false };
        }
      } finally {
        releaseBuildSlot();
      }
    };

    if (bypassCache) {
      return runBuild();
    }

    const promise = Promise.resolve().then(runBuild).finally(() => {
      if (inflight.get(inflightKey) === promise) inflight.delete(inflightKey);
    });
    inflight.set(inflightKey, promise);
    return promise;
  }

  function clear() {
    entries.clear();
    totalBytes = 0;
  }

  function resetStatsForTests() {
    entries.clear();
    inflight.clear();
    namespaceVersions.clear();
    totalBytes = 0;
    peakBytes = 0;
    hits = 0;
    misses = 0;
    evictions = 0;
    oversizedBypass = 0;
    staleDiscards = 0;
    peakConcurrentBuilds = activeBuilds;
  }

  function getStats() {
    const byNamespace = {};
    for (const entry of entries.values()) {
      if (!byNamespace[entry.namespace]) byNamespace[entry.namespace] = { entries: 0, bytes: 0 };
      byNamespace[entry.namespace].entries += 1;
      byNamespace[entry.namespace].bytes += entry.bytes;
    }
    return {
      totalBytes,
      maxBytes,
      maxItemBytes,
      entries: entries.size,
      maxEntries,
      hits,
      misses,
      evictions,
      oversizedBypass,
      staleDiscards,
      inflightKeys: inflight.size,
      activeBuilds,
      peakBytes,
      peakConcurrentBuilds,
      byNamespace,
    };
  }

  function onInvalidation(listener) {
    if (typeof listener !== 'function') return () => {};
    invalidationListeners.add(listener);
    return () => invalidationListeners.delete(listener);
  }

  return {
    get,
    set,
    getOrBuild,
    invalidateNamespace,
    bindDatasetToNamespaces,
    handleLocalInvalidation,
    reclaim,
    clear,
    resetStatsForTests,
    getStats,
    onInvalidation,
    maxBytes,
    maxEntries,
    maxItemBytes,
  };
}

// 进程唯一公共读缓存单例（默认严格 <= 64 MiB）
const publicReadCache = createPublicReadCache();

// 跨进程 Redis 失效广播（纯加速通道，绝不阻塞业务事务、绝不作为真相来源）
let _subscriberClient = null;
let _subscribed = false;

async function publishDatasetInvalidation(datasetKeys, meta = {}) {
  const keys = Array.isArray(datasetKeys) ? datasetKeys.filter(Boolean) : [datasetKeys].filter(Boolean);
  if (keys.length === 0) return;
  publicReadCache.handleLocalInvalidation(keys, { ...meta, source: 'local' });
  const { redis, redisUsable } = getRedisConfig();
  if (!redisUsable || !redisUsable()) return;
  try {
    const payload = JSON.stringify({
      keys,
      revision: meta.revision || null,
      ts: Date.now(),
      pid: process.pid,
    });
    await redis.client.publish(INVALIDATION_CHANNEL, payload);
  } catch (_) {
    // 失效消息允许丢失，PG 版本向量保证下一次请求强一致
  }
}

async function initInvalidationSubscriber() {
  const { redis, redisUsable } = getRedisConfig();
  if (_subscribed || !redisUsable || !redisUsable() || !redis || !redis.client || typeof redis.client.duplicate !== 'function') return false;
  try {
    const sub = redis.client.duplicate();
    sub.on('error', () => {});
    await sub.connect();
    await sub.subscribe(INVALIDATION_CHANNEL, (message) => {
      try {
        const parsed = JSON.parse(message);
        if (!parsed || !Array.isArray(parsed.keys)) return;
        if (parsed.pid === process.pid) return; // 本进程已本地处理
        publicReadCache.handleLocalInvalidation(parsed.keys, { ...parsed, source: 'redis' });
      } catch (_) {}
    });
    _subscriberClient = sub;
    _subscribed = true;
    return true;
  } catch (_) {
    return false;
  }
}

async function closeInvalidationSubscriber() {
  if (_subscriberClient) {
    try { await _subscriberClient.quit(); } catch (_) {}
    _subscriberClient = null;
  }
  _subscribed = false;
}

module.exports = {
  DEFAULT_MAX_BYTES,
  HARD_CEILING_BYTES,
  INVALIDATION_CHANNEL,
  estimatePayloadBytes,
  assertPublicNamespace,
  createPublicReadCache,
  publicReadCache,
  publishDatasetInvalidation,
  initInvalidationSubscriber,
  closeInvalidationSubscriber,
};

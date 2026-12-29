// @test-tier: pure
'use strict';

const assert = require('assert');
const { bootFrontendEnv } = require('./helpers/regression-harness');
const {
  HARD_CEILING_BYTES,
  createPublicReadCache,
  assertPublicNamespace,
} = require('../db/publicReadCache');
const {
  DATASET_REVISION_KEYS,
  DATASET_REVISION_REGISTRY,
  selectionInputRevisionKey,
} = require('../domain/datasetRevisionKeys');

async function testPublicReadCacheBoundsAndIsolation() {
  // 1. 禁止私有/账户/权限命名空间
  for (const bad of ['account:holdings', 'private_nav', 'user-profile', 'admin_jobs', 'personal:selection']) {
    assert.throws(() => assertPublicNamespace(bad), /禁止/);
  }
  assert.strictEqual(assertPublicNamespace('bond_list:daily'), 'bond_list:daily');

  // 2. 64 MiB 硬上限不可被配置突破
  const capped = createPublicReadCache({ maxBytes: 512 * 1024 * 1024 });
  assert.strictEqual(capped.maxBytes, HARD_CEILING_BYTES);

  // 3. 字节与条目双限 LRU 淘汰 + 超大项绕过
  const cache = createPublicReadCache({ maxBytes: 4096, maxEntries: 3, maxItemBytes: 1800, heapFactor: 1 });
  const r1 = cache.set('bond_list', 'k1', 'x'.repeat(500), { versionTag: 'v1' });
  assert.strictEqual(r1.stored, true);
  const r2 = cache.set('bond_list', 'k2', 'y'.repeat(500), { versionTag: 'v1' });
  assert.strictEqual(r2.stored, true);
  // 访问 k1 使其成为 MRU
  assert.ok(cache.get('bond_list', 'k1', 'v1'));
  // 写入 k3，再写入 k4 应先淘汰最久未用的 k2，而不是 k1
  cache.set('bond_list', 'k3', 'z'.repeat(500), { versionTag: 'v1' });
  cache.set('bond_list', 'k4', 'w'.repeat(500), { versionTag: 'v1' });
  assert.ok(cache.get('bond_list', 'k1', 'v1'), 'k1 应被 LRU 保留');
  assert.strictEqual(cache.get('bond_list', 'k2', 'v1'), null, 'k2 应被 LRU 淘汰');

  // 超大项直接绕过
  const oversized = cache.set('bond_list', 'big', 'a'.repeat(5000), { versionTag: 'v1' });
  assert.strictEqual(oversized.stored, false);
  assert.strictEqual(oversized.reason, 'oversized');
  assert.ok(cache.getStats().oversizedBypass >= 1);
  assert.ok(cache.getStats().evictions >= 1);
}

async function testSingleFlightAndVersionFence() {
  const cache = createPublicReadCache({ maxBytes: 1024 * 1024, maxEntries: 32, maxConcurrentBuilds: 2 });
  let buildCount = 0;
  let version = 'rev:1';

  // 同键并发合并只构建一次
  const [a, b, c] = await Promise.all([
    cache.getOrBuild({
      namespace: 'indices',
      key: 'overview',
      readVersion: async () => version,
      build: async () => {
        buildCount += 1;
        await new Promise((r) => setTimeout(r, 20));
        return { rows: [1, 2, 3], ver: version };
      },
    }),
    cache.getOrBuild({
      namespace: 'indices',
      key: 'overview',
      readVersion: async () => version,
      build: async () => {
        buildCount += 1;
        return { rows: [9], ver: version };
      },
    }),
    cache.getOrBuild({
      namespace: 'indices',
      key: 'overview',
      readVersion: async () => version,
      build: async () => {
        buildCount += 1;
        return { rows: [8], ver: version };
      },
    }),
  ]);
  assert.strictEqual(buildCount, 1, '同版本并发必须只构建一次');
  assert.deepStrictEqual(a.value, b.value);
  assert.deepStrictEqual(b.value, c.value);

  // 热读命中缓存
  const hit = await cache.getOrBuild({
    namespace: 'indices',
    key: 'overview',
    readVersion: async () => version,
    build: async () => {
      buildCount += 1;
      return { rows: [] };
    },
  });
  assert.strictEqual(hit.cacheHit, true);
  assert.strictEqual(buildCount, 1);

  // 构建过程中版本漂移：丢弃旧结果并重取一次
  version = 'rev:2';
  let driftBuilds = 0;
  const drifted = await cache.getOrBuild({
    namespace: 'indices',
    key: 'overview',
    readVersion: async () => version,
    build: async ({ versionTag }) => {
      driftBuilds += 1;
      if (driftBuilds === 1) {
        // 模拟构建期间另一进程推进了版本
        version = 'rev:3';
      }
      return { builtFor: versionTag };
    },
  });
  assert.strictEqual(driftBuilds, 2, '读后版本变更应自动重取一次');
  assert.strictEqual(drifted.versionTag, 'rev:3');
  assert.strictEqual(drifted.value.builtFor, 'rev:3');
  assert.ok(cache.getStats().staleDiscards >= 1);

  // 失效代次防过期持有者覆盖
  cache.bindDatasetToNamespaces(DATASET_REVISION_KEYS.COMMON_INDICES_HISTORY, ['indices']);
  let releaseSlowBuild;
  const slowPromise = cache.getOrBuild({
    namespace: 'indices',
    key: 'slow-item',
    versionTag: 'rev:10',
    build: () => new Promise((resolve) => {
      releaseSlowBuild = () => resolve({ ok: true });
    }),
  });
  await new Promise((r) => setTimeout(r, 5));
  // 慢构建尚未完成时触发失效
  cache.handleLocalInvalidation([DATASET_REVISION_KEYS.COMMON_INDICES_HISTORY]);
  releaseSlowBuild();
  await slowPromise;
  assert.strictEqual(cache.get('indices', 'slow-item', 'rev:10'), null, '过期构建不得写入已失效命名空间');
}

async function testFrontendSharedRequestScope() {
  const env = bootFrontendEnv({
    scripts: ['public/js/api/client.js'],
  });
  try {
    const win = env.window;
    let identity = 'user-alpha';
    let epoch = 1;
    win.SiteAuth = {
      getAccountIdentity: () => identity,
      getSessionEpoch: () => epoch,
    };

    const scopeA = win.siteApi.createRequestScope({ viewId: 'holdings', accountKey: 'acct-1' });
    const scopeB = win.siteApi.createRequestScope({ viewId: 'holdings', accountKey: 'acct-1' });
    const scopeOtherAccount = win.siteApi.createRequestScope({ viewId: 'holdings', accountKey: 'acct-2' });

    let fetchCount = 0;
    let abortedSignals = 0;
    let resolveFetch;
    const factory = ({ signal }) => {
      fetchCount += 1;
      if (signal) signal.addEventListener('abort', () => { abortedSignals += 1; });
      return new Promise((resolve) => {
        resolveFetch = () => resolve({ value: 'fresh-data', aborted: Boolean(signal && signal.aborted) });
      });
    };

    // 1. 同主体/代次/账户/页面/读键合并为一个底层请求
    const pA = scopeA.run(factory, { readKey: 'GET:/api/data/acct-1?scope=holdings' });
    const pB = scopeB.run(factory, { readKey: 'GET:/api/data/acct-1?scope=holdings' });
    assert.strictEqual(fetchCount, 1, '相同读键必须复用同一在途请求');

    // 2. 一个消费者退出不得取消另一个消费者的底层请求
    scopeA.abort();
    assert.strictEqual(abortedSignals, 0, '单消费者退出时不得取消其他消费者共享的底层请求');
    resolveFetch();
    const [resA, resB] = await Promise.all([pA, pB]);
    assert.strictEqual(resA.stale, true);
    assert.strictEqual(resB.stale, false);
    assert.strictEqual(resB.result.value, 'fresh-data');

    // 3. 最后一个消费者退出时取消底层请求
    let lastAborted = false;
    const pC1 = scopeA.run(({ signal }) => new Promise(() => {
      if (signal) signal.addEventListener('abort', () => { lastAborted = true; });
    }), { readKey: 'GET:/api/data/acct-1?scope=cancel-test' });
    const pC2 = scopeB.run(({ signal }) => new Promise(() => {
      if (signal) signal.addEventListener('abort', () => { lastAborted = true; });
    }), { readKey: 'GET:/api/data/acct-1?scope=cancel-test' });
    scopeA.dispose();
    assert.strictEqual(lastAborted, false, '仍有消费者在途时不得取消');
    scopeB.abort();
    assert.strictEqual(lastAborted, true, '最后一个消费者退出时必须取消底层请求');
    assert.strictEqual(win.siteApi._sharedInflightReadCount(), 0);

    // 4. 不同账户键不互相复用
    let otherFetchCount = 0;
    const pOther1 = scopeB.run(async () => { otherFetchCount += 1; return 'b'; }, { readKey: 'same-op' });
    const pOther2 = scopeOtherAccount.run(async () => { otherFetchCount += 1; return 'other'; }, { readKey: 'same-op' });
    await Promise.all([pOther1, pOther2]);
    assert.strictEqual(otherFetchCount, 2, '不同账户禁止复用在途读');

    // 5. 切号自动作废旧响应
    let resolveAuthSwitch;
    const pSwitch = scopeOtherAccount.run(() => new Promise((r) => { resolveAuthSwitch = () => r('old-user-data'); }));
    identity = 'user-beta';
    epoch = 2;
    resolveAuthSwitch();
    const resSwitch = await pSwitch;
    assert.strictEqual(resSwitch.stale, true, '切换身份后迟到响应必须判为 stale');
    assert.strictEqual(resSwitch.result, null);
  } finally {
    if (typeof env.close === 'function') env.close();
  }
}

async function testF04AndF05FaultInjection() {
  // F-04a：含 1 MiB 字符串的 Map 必须被深遍历计量 >= 2 MiB，绝不可被 JSON.stringify 误估为 64 B
  const { estimatePayloadBytes, publicReadCache } = require('../db/publicReadCache');
  const realtimeCache = require('../application/stockSelection/realtimeCache');
  const bigMap = new Map([['600519.SH', 'X'.repeat(1024 * 1024)]]);
  const measured = estimatePayloadBytes({ stockHistory: bigMap });
  assert.ok(measured >= 2 * 1024 * 1024, `含 1 MiB 数据的 Map 估算必须 >= 2 MiB，实际仅 ${measured} B`);

  const tightCache = createPublicReadCache({ maxBytes: 512 * 1024, maxItemBytes: 256 * 1024, maxEntries: 16 });
  const bigRes = tightCache.set('bond_list', 'huge-map', { stockHistory: bigMap }, { versionTag: 'v1' });
  assert.strictEqual(bigRes.stored, false, '超出单条容量上限的 Map 必须拒绝落库');
  assert.strictEqual(bigRes.reason, 'oversized');

  // F-04b：统一公共缓存失效 stock_selection:realtime 后，选股读取不得从第二份本地 Map 读出旧值
  realtimeCache.clearUnifiedScreenCache();
  realtimeCache.writeScreenCache('probe-key', { rows: [{ code: '600519.SH' }], watermark: 'w1' });
  assert.ok(realtimeCache.readScreenCache('probe-key'), '写入后应可命中');
  publicReadCache.invalidateNamespace(realtimeCache.SCREEN_PUBLIC_CACHE_NS);
  assert.strictEqual(realtimeCache.readScreenCache('probe-key'), null, '公共缓存失效后绝不得从第二份本地 Map 读回旧值');

  // F-05a：版本连续 1 -> 2 -> 3 漂移耗尽重试后，严禁给来自版本 2 的构建结果贴上版本 3 的标签
  const driftCache = createPublicReadCache({ maxBytes: 1024 * 1024 });
  let ver = 1;
  const driftRes = await driftCache.getOrBuild({
    namespace: 'bond_list',
    key: 'drift-123',
    readVersion: async () => String(ver),
    build: async ({ versionTag }) => {
      ver += 1; // 每次构建期间版本推进
      return { builtAt: versionTag };
    },
    maxRetries: 1,
  });
  assert.strictEqual(driftRes.versionDrifted, true);
  assert.strictEqual(driftRes.versionTag, null, '漂移耗尽时 versionTag 必须为 null，严禁给旧值贴新版本标签');
  assert.strictEqual(driftRes.builtVersionTag, '2');
  assert.strictEqual(driftRes.latestVersionTag, '3');
  assert.strictEqual(driftRes.value.builtAt, '2');
  assert.strictEqual(driftCache.get('bond_list', 'drift-123', '3'), null, '漂移结果绝不得以版本 3 写入缓存');

  // F-05b：读后版本校验抛错或返回 null 时，禁止写入缓存且 versionTag 为 null
  let firstRead = true;
  const errVerRes = await driftCache.getOrBuild({
    namespace: 'bond_list',
    key: 'ver-read-fail',
    readVersion: async () => {
      if (firstRead) { firstRead = false; return 'v10'; }
      return null;
    },
    build: async () => ({ rows: [1, 2, 3] }),
  });
  assert.strictEqual(errVerRes.versionTag, null);
  assert.strictEqual(errVerRes.versionUnverified, true);
  assert.strictEqual(driftCache.get('bond_list', 'ver-read-fail', 'v10'), null);

  // F-04c 第二轮：在途构建期间作废命名空间，同键同版本新读不得 coalesce 到旧在途构建
  const raceCache = createPublicReadCache({ maxBytes: 1024 * 1024 });
  let releaseOld;
  let buildCall = 0;
  const oldPromise = raceCache.getOrBuild({
    namespace: 'bond_list',
    key: 'race-inflight',
    versionTag: 'v1',
    build: () => {
      buildCall += 1;
      return new Promise((resolve) => {
        releaseOld = () => resolve({ val: 'old' });
      });
    },
  });
  await new Promise((r) => setImmediate(r));
  raceCache.invalidateNamespace('bond_list');
  const newPromise = raceCache.getOrBuild({
    namespace: 'bond_list',
    key: 'race-inflight',
    versionTag: 'v1',
    build: async () => {
      buildCall += 1;
      return { val: 'new' };
    },
  });
  const newRes = await newPromise;
  releaseOld();
  const oldRes = await oldPromise;
  assert.strictEqual(buildCall, 2, '失效后同键同版本新读必须启动新构建而非共享旧在途构建');
  assert.strictEqual(newRes.value.val, 'new', '失效后新读绝不得收到 old');
  assert.ok(!newRes.coalesced, '失效后新读不得标记 coalesced');
  assert.strictEqual(oldRes.versionTag, null, '构建期间被作废的旧结果不得返回已认证 versionTag');
  assert.strictEqual(raceCache.get('bond_list', 'race-inflight', 'v1').value.val, 'new', '缓存中必须保留新值');
}

async function main() {
  assert.ok(DATASET_REVISION_REGISTRY.length >= 8);
  assert.strictEqual(selectionInputRevisionKey('HK'), DATASET_REVISION_KEYS.STOCK_SELECTION_INPUTS_HK);
  await testPublicReadCacheBoundsAndIsolation();
  await testSingleFlightAndVersionFence();
  await testF04AndF05FaultInjection();
  await testFrontendSharedRequestScope();
  console.log('OK perf-cache-invalidation-scope.test.js (all assertions passed)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

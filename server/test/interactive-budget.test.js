// @test-tier: pure
// 交互等待预算与在途合并（12.3 A）：超时只解除当前等待，不取消共享请求；同键跟随者复用结果；结束后自动清理。
const assert = require('assert');
const { waitWithBudget, createInFlightMerger } = require('../services/interactiveBudget');

(async () => {
  // A. 预算内返回结果
  const quick = await waitWithBudget(Promise.resolve({ rate: 0.91 }), 200);
  assert.strictEqual(quick.value.rate, 0.91);
  assert.strictEqual(quick.pending, false);

  // B. 超时返回 pending，原 Promise 仍在后台继续并可完成，不被取消
  let finishShared;
  const shared = new Promise((resolve) => { finishShared = resolve; });
  const started = Date.now();
  const timedOut = await waitWithBudget(shared, 30);
  assert.ok(Date.now() - started >= 25, '必须达到预算后才解除等待');
  assert.strictEqual(timedOut.pending, true, '超时必须标记仍在更新');
  assert.strictEqual(timedOut.value, null);
  finishShared({ rate: 0.9 });
  assert.strictEqual((await shared).rate, 0.9, '共享请求不受订阅者超时影响');

  // C. 失败按已结束处理，不标记 pending
  const failed = await waitWithBudget(Promise.reject(new Error('upstream')), 200);
  assert.strictEqual(failed.value, null);
  assert.strictEqual(failed.pending, false);

  // D. 同键合并：并发跟随者复用同一结果，工厂只执行一次
  const merger = createInFlightMerger();
  let factoryCalls = 0;
  let release;
  const factory = () => { factoryCalls++; return new Promise((resolve) => { release = resolve; }); };
  const a = merger.run('HKD:CNY:realtime:2026-12-18', factory);
  const b = merger.run('HKD:CNY:realtime:2026-12-18', factory);
  await Promise.resolve();
  assert.strictEqual(a, b, '同键并发调用必须共享同一个 Promise');
  assert.strictEqual(factoryCalls, 1, '同键在途期间工厂只执行一次');
  assert.strictEqual(merger.size(), 1);
  release({ rate: 0.9 });
  assert.strictEqual((await a).rate, 0.9);
  await Promise.resolve();
  assert.strictEqual(merger.size(), 0, '完成后必须清理在途记录');

  // E. 不同键互不合并；失败后下次可重新发起
  let n = 0;
  const first = merger.run('k1', () => { n++; return Promise.reject(new Error('fail')); });
  await first.then(() => assert.fail('应拒绝'), () => {});
  await Promise.resolve();
  assert.strictEqual(merger.size(), 0, '失败后也必须清理，不能永久复用失败结果');
  const retried = merger.run('k1', () => { n++; return Promise.resolve('ok'); });
  assert.strictEqual(await retried, 'ok');
  assert.strictEqual(n, 2, '失败后允许重新发起同一键请求');

  console.log('interactive-budget: 预算超时、共享请求继续、在途合并与失败清理通过');
})().catch((err) => { console.error(err); process.exit(1); });

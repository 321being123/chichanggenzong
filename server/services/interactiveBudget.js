// 交互等待预算（2026-12-20 全站性能专项 12.3 A）：
// 把共享异步结果限制在交互预算内返回；超时只解除当前等待，不取消共享请求、不伪造成功。
'use strict';

function waitWithBudget(promise, budgetMs) {
  const budget = Number(budgetMs);
  if (!Number.isFinite(budget) || budget <= 0) {
    return Promise.resolve(promise).then(
      (value) => ({ value: value == null ? null : value, pending: false }),
      () => ({ value: null, pending: false })
    );
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = (value, pending) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ value: value == null ? null : value, pending });
    };
    const timer = setTimeout(() => finish(null, true), budget);
    Promise.resolve(promise).then((value) => finish(value, false), () => finish(null, false));
  });
}

// 同键在途请求合并：跟随者复用同一个 Promise；任一订阅者离开不取消共享请求；成功或失败结束后自动清理。
function createInFlightMerger() {
  const inflight = new Map();
  return {
    run(key, factory) {
      if (inflight.has(key)) return inflight.get(key);
      const promise = Promise.resolve().then(factory).finally(() => {
        if (inflight.get(key) === promise) inflight.delete(key);
      });
      inflight.set(key, promise);
      return promise;
    },
    size() { return inflight.size; },
  };
}

module.exports = { waitWithBudget, createInFlightMerger };

// 请求内分段计时（2026-12-20 全站性能专项 12.2）：用单调时钟累计各阶段耗时，仅随访问日志输出慢请求摘要。
// 只记录阶段名与毫秒数，不记录原路径参数、账号、正文或 SQL 参数；无请求上下文或计时失败时静默跳过，不能阻断业务。
'use strict';
const { AsyncLocalStorage } = require('async_hooks');

const storage = new AsyncLocalStorage();

function nowMs() {
  return Number(process.hrtime.bigint()) / 1e6;
}

function current() {
  return storage.getStore() || null;
}

function add(name, durationMs) {
  const context = current();
  if (!context || !name) return;
  const value = Number(durationMs);
  if (!Number.isFinite(value) || value <= 0) return;
  context.phases[name] = Math.round(((context.phases[name] || 0) + value) * 10) / 10;
}

function addSince(name, startedAt) {
  if (!current() || !Number.isFinite(startedAt)) return;
  add(name, nowMs() - startedAt);
}

// 作为 Express 中间件挂载：创建请求上下文并在 res finish/close 时定住结束时刻（单调时钟）。
function begin(req, res, next) {
  const context = { startedAt: nowMs(), phases: {} };
  req.timing = context;
  res.on('finish', function () {
    context.finished = true;
    if (!Number.isFinite(context.endedAt)) context.endedAt = nowMs();
  });
  res.on('close', function () {
    if (!Number.isFinite(context.endedAt)) {
      context.endedAt = nowMs();
      context.aborted = true;
    }
  });
  storage.run(context, function () { next(); });
}

function summary(context) {
  try {
    if (!context || !Number.isFinite(context.startedAt)) return null;
    const end = Number.isFinite(context.endedAt) ? context.endedAt : nowMs();
    return {
      totalMs: Math.max(Math.round((end - context.startedAt) * 10) / 10, 0),
      phases: Object.assign({}, context.phases || {}),
      aborted: context.aborted === true,
    };
  } catch (_) {
    return null;
  }
}

module.exports = { nowMs, current, add, addSince, begin, summary };

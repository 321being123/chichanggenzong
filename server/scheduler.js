// ========== 单一后台任务注册清单（WORKER-01） ==========
// Web 兼容模式与独立 Worker 共用同一份清单，避免再次漏注册任务。
// 历史差异已在此对齐：
//   - Web 原缺 backfillMissingCloses / ensureHolidaysCurrent / runHkTradeRulesSync('startup') 启动补漏；
//   - Worker 原缺 scheduleMarketVolatilitySync 周期调度。
// 现统一为：启动补漏（幂等+PG 锁）+ 周期调度，二者均由 startScheduler() 触发。
const { ensureHolidaysCurrent } = require('./jobs/holidaySync');
const { scheduleAllMarketCloses, backfillMissingCloses } = require('./jobs/marketClose');
const { runNavSnapshotJob } = require('./jobs/navSnapshot');
const { runIndexBaselineJob, runIndexRecentJob } = require('./jobs/indexBaseline');
const { runHkRateJob } = require('./jobs/hkRate');
const { scheduleBondSafetyRefresh } = require('./jobs/bondSafetyRefresh');
const { scheduleIpoCalendarRefresh } = require('./jobs/ipoCalendarRefresh');
const { scheduleIpoHistorySync, runIpoHistoryStartupCatchup } = require('./jobs/ipoHistorySync');
const { scheduleStockAnalysisRefresh } = require('./jobs/stockAnalysisRefresh');
const { scheduleConvertibleBondRefresh } = require('./jobs/convertibleBondRefresh');
const { runRedemptionStartupCatchup, runRevisionStartupCatchup } = require('./jobs/convertibleBondRefresh');
const { scheduleMarketVolatilitySync } = require('./jobs/marketVolatilitySync');
const { scheduleHkTradeRulesSync, runHkTradeRulesSync } = require('./jobs/hkTradeRulesSync');
const { scheduleArbitrageSync } = require('./jobs/arbitrageSync');
const { heartbeat } = require('./services/jobScheduleSlots');
const { startDurableExecutor } = require('./services/jobOrchestrator');

let orchestrationStarted = false;
let orchestrationObserverTimer = null;
let startupTasksPromise = Promise.resolve();
let heartbeatPending = Promise.resolve();
let schedulerStopping = false;

function productionSchedulerEnabled() {
  return process.env.NODE_ENV === 'production';
}

function startJobOrchestrationObserver() {
  // FIX-12：下线 DURABLE_SCHEDULER='0' 老双轨，停机后禁止再启动观察器
  if (schedulerStopping || orchestrationStarted || process.env.JOB_ORCHESTRATION_ENABLED === '0') return;
  orchestrationStarted = true;
  const beat = () => {
    heartbeatPending = heartbeatPending.then(() => {
      if (schedulerStopping) return;
      return heartbeat(process.env.JOB_PROCESS_ROLE || 'web');
    }).catch(error => console.warn('[job-orchestration] Worker 心跳写入失败:', error.message));
  };
  beat();
  // 计划状态只由 durable executor 的 runDueSlots() 同步，观察器只保留心跳，
  // 避免观察器与执行器同时 reconcile 同一计划实例。
  orchestrationObserverTimer = setInterval(beat, 60 * 1000);
  if (orchestrationObserverTimer.unref) orchestrationObserverTimer.unref();
}

// 启动即执行的补漏/快照（幂等、带 PG 锁，多实例仅一个真正执行）
const STARTUP_TASKS = [
  { name: 'holidaySync', run: () => ensureHolidaysCurrent() },
  {
    name: 'backfillCloses',
    run: () => backfillMissingCloses()
      .then(() => runNavSnapshotJob())
      .then(() => runIndexRecentJob())
      .then(() => runHkRateJob())
  },
  { name: 'indexBaseline', run: () => runIndexBaselineJob() },
  { name: 'hkTradeRulesStartup', run: () => runHkTradeRulesSync('startup') },
  { name: 'ipoHistoryStartupCatchup', run: () => runIpoHistoryStartupCatchup() },
  { name: 'redemptionStartupCatchup', run: () => runRedemptionStartupCatchup() },
  { name: 'revisionStartupCatchup', run: () => runRevisionStartupCatchup() }
];

// 周期调度注册（调用即按 cron/间隔排期，不阻塞）
const SCHEDULED_TASKS = [
  { name: 'marketCloses', register: () => scheduleAllMarketCloses() },
  { name: 'marketVolatilitySync', register: () => scheduleMarketVolatilitySync() },
  { name: 'bondSafetyRefresh', register: () => scheduleBondSafetyRefresh() },
  { name: 'stockAnalysisRefresh', register: () => scheduleStockAnalysisRefresh() },
  { name: 'convertibleBondRefresh', register: () => scheduleConvertibleBondRefresh() },
  { name: 'ipoCalendarRefresh', register: () => scheduleIpoCalendarRefresh() },
  { name: 'ipoHistorySync', register: () => scheduleIpoHistorySync() },
  { name: 'hkTradeRulesSync', register: () => scheduleHkTradeRulesSync() },
  { name: 'arbitrageSync', register: () => scheduleArbitrageSync() },
  // 月度休市日自愈：每天检查一次是否需要更新。不能把 30 天毫秒数直接交给 setInterval，
  // Node 定时器最大约 24.8 天，溢出后会退化为约 1ms 高频执行。
  // 注意：此处故意不 unref，作为独立 Worker 进程的保活句柄（迁移前 worker.js 的内联 setInterval 即承担此职责）。
  { name: 'holidaySyncMonthly', register: () => setInterval(() => {
      ensureHolidaysCurrent().catch(e => console.warn('[scheduler] 休市日月度核对失败:', e && e.message));
    }, 24 * 60 * 60 * 1000) }
];

// 供测试断言的清单（与技术架构后台任务清单逐项一致）
const SCHEDULER_REGISTRY = {
  startup: STARTUP_TASKS.map(t => t.name),
  scheduled: SCHEDULED_TASKS.map(t => t.name)
};

async function runStartupTasks() {
  const tasks = STARTUP_TASKS.filter(t => ['holidaySync', 'indexBaseline', 'redemptionStartupCatchup', 'revisionStartupCatchup'].includes(t.name));
  for (const t of tasks) {
    if (schedulerStopping) break;
    try { await t.run(); }
    catch (e) { console.error(`[scheduler] 启动任务 ${t.name} 失败:`, e && e.message); }
  }
}

function registerScheduledTasks() {
  // FIX-12：持久化调度为唯一周期调度入口，不再回退本地定时器双轨
  if (!schedulerStopping) startDurableExecutor();
}

// Web 兼容模式与独立 Worker 共用：启动补漏 + 周期调度一起拉起
async function startScheduler() {
  if (schedulerStopping) return;
  if (!productionSchedulerEnabled()) {
    console.log('[scheduler] 非生产环境不启动后台任务调度');
    return;
  }
  startJobOrchestrationObserver();
  startupTasksPromise = runStartupTasks();
  await startupTasksPromise;
  registerScheduledTasks();
}

async function waitForStartupTasks(timeoutMs) {
  const waitMs = Math.max(Number(timeoutMs) || 0, 0);
  if (!waitMs) return startupTasksPromise;
  return Promise.race([
    startupTasksPromise,
    new Promise(resolve => setTimeout(resolve, waitMs)),
  ]);
}

function stopJobOrchestrationObserver() {
  schedulerStopping = true;
  if (orchestrationObserverTimer) clearInterval(orchestrationObserverTimer);
  orchestrationObserverTimer = null;
  orchestrationStarted = false;
  return heartbeatPending;
}

module.exports = { startScheduler, waitForStartupTasks, stopJobOrchestrationObserver, runStartupTasks, registerScheduledTasks, startJobOrchestrationObserver, SCHEDULER_REGISTRY };

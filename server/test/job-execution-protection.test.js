const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

// 本测试会主动制造 degraded 告警；单独运行时也必须隔离开发机真实 SMTP。
process.env.NODE_ENV = 'test';
process.env.ALERT_EMAIL_TO = '';
process.env.ALERT_EMAIL_FROM = '';

const root = path.join(__dirname, '..', '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const definitions = require('../services/jobDefinitions');
const slots = read('server/services/jobScheduleSlots.js') + read('server/repositories/jobScheduleSlotsRepository.js');
const orchestrator = read('server/services/jobOrchestrator.js') + read('server/repositories/jobOrchestratorRepository.js');
const valuation = read('server/jobs/convertibleBondRefresh.js') + read('server/repositories/convertibleBondRefreshRepository.js');
const { readServiceSource } = require('./helpers/service-source');
const bondAnalysis = readServiceSource('convertibleBondAnalysis');
const stockAnalysisJob = read('server/jobs/stockAnalysisRefresh.js');
const stockJob = read('server/jobs/stockAnalysisRefresh.js');
const slotService = read('server/services/jobScheduleSlots.js') + read('server/repositories/jobScheduleSlotsRepository.js');
const adminUi = read('public/js/admin.js') + '\n' + read('public/js/views/admin-jobs-view.js');
const pythonGuard = read('ipo-report/external_call_guard.py');
const externalGuard = read('server/services/externalCallGuard.js');
// 2026-11-02 N0：建库/清理抽到 server/test/lib/testDatabase.js，全量与单文件入口共用同一实现，
// 断言必须同时覆盖入口与共享实现，否则会因搬家误判成「隔离库被去掉」。
const testRunner = read('server/test/run-all.js') + read('server/test/lib/testDatabase.js');
const tushareClient = read('server/services/tushare.js');
const identitySource = read('server/services/securityIdentity.js');
const financialArchitecture = read('server/repositories/stockProjectionRepository.js');
const ipoHistoryJob = read('server/jobs/ipoHistorySync.js') + read('server/repositories/ipoHistorySyncRepository.js');
const runnerProcess = read('server/services/jobRunnerProcess.js');
const motiveService = read('server/services/convertibleBondRevisionMotiveService.js') + read('server/repositories/convertibleBondRevisionMotiveServiceRepository.js');
const redemptionSync = read('server/services/convertibleBondRedemptionSync.js') + read('server/repositories/convertibleBondRedemptionSyncRepository.js');
const marketService = read('server/services/market.js') + read('server/repositories/marketRepository.js');
const hkIpoSync = read('server/jobs/hkIpoSync.js');
const alertMailer = read('server/services/jobAlertMailer.js') + read('server/repositories/jobAlertMailerRepository.js');
const hkexIpo = readServiceSource('hkexIpo');
const hkexAnnouncement = read('server/services/hkexAnnouncement.js');
const cninfoAnnouncement = read('server/services/cninfoAnnouncement.js');
const hkDailyCoverage = read('server/services/hkDailyCoverage.js') + read('server/repositories/hkDailyCoverageRepository.js');
const ipoFetch = read('ipo-report/ipo_lib_fetch.py');
const stockAnalysisService = read('server/services/stockAnalysis.js') + read('server/repositories/stockAnalysisRepository.js');

const budgetEnvBackup = {};
for (const key of ['TUSHARE_PER_MINUTE_BUDGET', 'TUSHARE_DAILY_BUDGET', 'TUSHARE_BACKUP_PER_MINUTE_BUDGET', 'TUSHARE_BACKUP_DAILY_BUDGET', 'CNINFO_PER_MINUTE_BUDGET', 'CNINFO_DAILY_BUDGET', 'TENCENT_PER_MINUTE_BUDGET', 'TENCENT_DAILY_BUDGET', 'SSE_PER_MINUTE_BUDGET', 'SSE_DAILY_BUDGET', 'SZSE_PER_MINUTE_BUDGET', 'SZSE_DAILY_BUDGET']) {
  budgetEnvBackup[key] = process.env[key];
  delete process.env[key];
}
const budgetGuard = require('../services/externalCallGuard');
assert.deepStrictEqual(budgetGuard.getExternalBudgetLimits('tushare'), { minute: null, day: null },
  '主 Tushare 不得使用运行时来源级默认预算');
assert.deepStrictEqual(budgetGuard.getExternalBudgetLimits('tushare_backup'), { minute: null, day: null },
  '备用 Tushare 不得使用运行时来源级默认预算');
assert.deepStrictEqual(budgetGuard.getExternalBudgetLimits('cninfo'), { minute: null, day: null },
  '巨潮不得使用运行时来源级默认预算');
assert.deepStrictEqual(budgetGuard.getExternalBudgetLimits('tencent'), { minute: null, day: null },
  '腾讯当前不设置本系统分钟/日预算');
assert.deepStrictEqual(budgetGuard.getExternalBudgetLimits('sse'), { minute: null, day: null },
  '上交所公告不得设置本系统分钟/日预算');
assert.deepStrictEqual(budgetGuard.getExternalBudgetLimits('szse'), { minute: null, day: null },
  '深交所公告不得设置本系统分钟/日预算');
for (const [key, value] of Object.entries(budgetEnvBackup)) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

for (const definition of definitions.JOB_DEFINITIONS) {
  assert.ok(definition.retryPolicy, `${definition.jobCode} 缺少 retryPolicy`);
  assert.ok(Array.isArray(definition.externalSources), `${definition.jobCode} 缺少 externalSources`);
  assert.ok(definition.catchupMode, `${definition.jobCode} 缺少 catchupMode`);
  assert.ok(definition.dataDatePolicy, `${definition.jobCode} 缺少 dataDatePolicy`);
  assert.ok(Array.isArray(definition.externalApis), `${definition.jobCode} 缺少 externalApis`);
  assert.ok(Array.isArray(definition.producesDatasets), `${definition.jobCode} 缺少 producesDatasets`);
  assert.ok(Array.isArray(definition.consumesDatasets), `${definition.jobCode} 缺少 consumesDatasets`);
  assert.ok(Array.isArray(definition.datasetDependencies), `${definition.jobCode} 缺少 datasetDependencies`);
  assert.ok(definition.maxExternalCallsPerRun === null || Number.isFinite(Number(definition.maxExternalCallsPerRun)), `${definition.jobCode} 缺少 maxExternalCallsPerRun`);
  if (definition.externalApis.length) {
    assert.strictEqual(definition.maxExternalCallsPerRun, null, `${definition.jobCode} 不得配置臆造的任务调用数上限`);
  }
}
const declaredDailyBudget = definitions.JOB_DEFINITIONS
  .reduce((sum, job) => sum + definitions.declaredDailyExternalCallBudget(job), 0);
const scheduledDailyBudget = definitions.JOB_DEFINITIONS.filter(job => !job.manualOnly)
  .reduce((sum, job) => sum + definitions.declaredDailyExternalCallBudget(job), 0);
assert.strictEqual(declaredDailyBudget, 0, '未核验的任务调用预算必须保持为空');
assert.strictEqual(scheduledDailyBudget, 0, '定时任务不得汇总臆造调用预算');
assert.strictEqual(definitions.getJobDefinition('bond_safety_refresh').hour, 8, '安全评分必须在共享主链之后执行');
assert.strictEqual(definitions.getJobDefinition('bond_safety_refresh').minute, 30, '安全评分必须在08:30执行');
assert.deepStrictEqual(definitions.getJobDefinition('bond_safety_refresh').dependencyCodes, ['convertible_bond_universe_refresh'], '安全评分必须依赖可转债主链');
assert.ok(!definitions.JOB_DEFINITIONS.some(item => item.jobCode === 'convertible_bond_redemption_announcement_sync'), '强赎公告不得保留第二个定时采集任务');
const unifiedBondAnnouncements = definitions.getJobDefinition('convertible_bond_announcement_history_sync');
assert.ok(unifiedBondAnnouncements.externalApis.includes('cb_issue') && unifiedBondAnnouncements.producesDatasets.includes('bond_redemption_events'),
  '统一可转债公告任务必须同时承担发行事实和强赎事件');
assert.ok(unifiedBondAnnouncements.additionalSchedules.some(item => item.mode === 'calendar' && item.hour === 17 && item.minute === 30),
  '统一可转债公告任务必须在打新日历前执行晚间增量');
assert.ok(definitions.getJobDefinition('ipo_calendar_refresh').catchupMode === 'latest_only');
assert.strictEqual(definitions.getJobDefinition('hk_ipo_enrichment').mode, 'enrichment', '港股 IPO 补全任务必须声明自身执行模式');
assert.ok(/mode: definition\.mode \|\| 'core'/.test(slotService), '默认计划槽位必须继承任务声明的执行模式');
assert.ok(/slot\.request_payload\?\.mode/.test(read('server/services/jobRecoveryEvidence.js')), '恢复证据必须核对槽位的实际声明模式');
const hkIpoPreopen = definitions.getJobDefinition('hk_ipo_preopen');
assert.deepStrictEqual(hkIpoPreopen.additionalSchedules.map(item => [item.hour, item.minute, item.mode]), [
  [12, 5, 'subscription_midday'], [16, 10, 'subscription_close'],
], '港股认购倍数应在午间和收盘后复用盘前任务创建时段槽');
assert.deepStrictEqual(hkIpoPreopen.datasetPublicationByMode.subscription_midday.publish, ['hk_ipo_subscription_signals']);
assert.deepStrictEqual(hkIpoPreopen.datasetPublicationByMode.subscription_close.publish, ['hk_ipo_subscription_signals']);
assert.ok(!definitions.getJobDefinition('hk_ipo_enrichment').externalApis.includes('hk_ipo_public_page'),
  '晚间官方资料补全不得额外采集 HKIPOx 申购倍数，确保每天只有三个采集时点');
const ipoReport = definitions.getJobDefinition('ipo_calendar_refresh');
const ipoFacts = definitions.getJobDefinition('ipo_history_sync');
assert.deepStrictEqual(ipoReport.externalApis, [], '打新日报不得调用外部接口');
assert.strictEqual(ipoReport.maxExternalCallsPerRun, 0, '打新日报外部调用预算必须为0');
assert.deepStrictEqual(ipoReport.dependencyCodes || [], [],
  '打新日报不得绑定整条任务状态，只能以当天事实分区质量门禁校验');
assert.strictEqual(ipoReport.requiresDataWatermark, false,
  '只读打新日报已由事实分区质量门禁验收，不应再要求任务级日期水位');
assert.ok(ipoReport.datasetDependencies.some(item => item.datasetCode === 'ipo_history' && item.requireQualityStatus === 'passed')
  && ipoReport.datasetDependencies.some(item => item.datasetCode === 'bond_issuance_events' && item.requireQualityStatus === 'passed'),
  '打新日报必须依赖当天通过质量门禁的新股和新债事实分区');
assert.ok(ipoReport.additionalSchedules.some(item => item.mode === 'enrichment' && item.hour === 19 && item.minute === 45),
  '打新日报必须在晚间资料补全后刷新发行阶段预测');
assert.ok(ipoFacts.externalApis.includes('new_share'), 'IPO事实同步必须是new_share采集者');
assert.ok(ipoFacts.additionalSchedules.some(item => item.mode === 'core' && item.hour === 19 && item.minute === 30 && item.freshnessGate === false),
  'IPO 19:30核心轮次不得被统一新鲜度短路跳过');
assert.strictEqual(definitions.externalCallLimitForMode(ipoFacts, 'core'), null, 'IPO核心阶段不得设置臆造调用上限');
assert.strictEqual(definitions.externalCallLimitForMode(ipoFacts, 'enrichment'), null, 'IPO晚间补全不得设置臆造调用上限');
const marketVolatility = definitions.getJobDefinition('market_volatility_sync');
assert.strictEqual(marketVolatility.maxExternalCallsPerRun, null, '市场波动不得设置内部单批外部调用上限');
assert.strictEqual(definitions.externalCallLimitForMode(marketVolatility), null, '市场波动应由来源级保护和任务超时负责止损');
assert.strictEqual(definitions.getJobDefinition('market_close:LOF/ETF').maxExternalCallsPerRun, null, 'LOF/ETF收盘不得设置臆造调用上限');
assert.strictEqual(definitions.getJobDefinition('index_recent').maxExternalCallsPerRun, null, '指数补齐不得设置臆造调用上限');
assert.strictEqual(definitions.getJobDefinition('convertible_bond_universe_refresh').maxExternalCallsPerRun, null, '可转债主链不得设置臆造调用上限');
assert.strictEqual(definitions.getJobDefinition('convertible_bond_announcement_history_sync').maxExternalCallsPerRun, null, '可转债公告同步不得设置臆造调用上限');
assert.strictEqual(definitions.getJobDefinition('index_recent').dataDatePolicy, 'previous_trading_day', '指数补齐应按最近完整交易日验收');
assert.strictEqual(definitions.getJobDefinition('arbitrage_sync').maxExternalCallsPerRun, null, '套利公告不得设置臆造调用上限');
assert.strictEqual(definitions.getJobDefinition('arbitrage_reparse').maxExternalCallsPerRun, null, '套利公告重解析不得设置臆造调用上限');
assert.deepStrictEqual(definitions.getJobDefinition('arbitrage_reparse').externalApis, ['cninfo', 'hkex'], '套利公告重解析必须声明官方 PDF 来源');
// 阶段 3 收敛后，自动排程的 new_share 采集者只剩 exchange_announcements_sync；
// 旧的 ipo_history_sync 保留定义仅供手工定向触发（supersededBy），不再构成第二个采集入口。
assert.strictEqual(definitions.JOB_DEFINITIONS.filter(job => job.externalApis.includes('new_share') && !job.supersededBy && !job.manualOnly).length, 1,
  'new_share 在自动排程的任务契约中只能有一个采集者');
assert.ok(definitions.getJobDefinition('hk_trade_rules_sync').catchupMode === 'latest_only');
assert.ok(/WHERE \(status='pending'[\s\S]*status IN \('failed','waiting_external'\)/.test(slots), 'degraded/blocked 不得直接进入待执行筛选');
assert.ok(/status IN \('pending','failed','waiting_external'\)/.test(slots), '领取任务不得领取 degraded');
assert.match(slots, /if \(slot\.status === 'waiting_external'\) return slot;/, '外部等待槽位不得被旧失败运行记录覆盖');
assert.ok(/freshnessGate/.test(orchestrator) && /externalCalls: 0/.test(orchestrator), '外部任务必须先执行本地新鲜度门禁');
assert.ok(/DURABLE_JOB_RUN/.test(orchestrator) && /唯一 job_runs/.test(read('server/db/jobs.js')), '子进程不得创建嵌套 job_runs');
const valuationRunner = valuation.slice(valuation.indexOf('async function runRefreshChain'), valuation.indexOf('function nextShanghaiDelay'));
assert.ok(!/syncConvertibleBondUniverseWithBackfill/.test(valuationRunner), '估值 Runner 不得嵌套可转债行情同步');
assert.ok(!/syncConvertibleBondSuspensions/.test(valuationRunner), '估值 Runner 不得重复调用 suspend_d，停牌日由行情主采集链路统一拉取');
assert.ok(/derivedCoverage >= 0\.8/.test(bondAnalysis) && /minimumPriced/.test(bondAnalysis), '可转债半成品行情不得覆盖完整行情日');
assert.ok(/runRefreshChain\(reason, businessDate\)/.test(read('server/services/jobRunners.js')), '人工补跑估值必须沿用计划业务日期');
assert.ok(/stock_basic\\s\+返回空数据/.test(stockAnalysisJob) && /skippedCodes/.test(stockAnalysisJob), '无股票基础档案不得阻断整批分析任务');
assert.ok(/duplicate-success:/.test(orchestrator), '同一计划槽位重复成功必须告警');
assert.ok(/r\.slot_id=current_slot\.slot_id/.test(orchestrator), '重复成功必须按同一个计划槽位判定');
assert.ok(!/s\.business_date=current_slot\.business_date/.test(orchestrator), '不同计划时间的合法成功不能互相触发重复告警');
assert.ok(/freshness_validation/.test(slotService) && /业务执行结果/.test(adminUi), '后台必须分开展示业务执行和新鲜度校验');
assert.ok(/ops\.external_call_budgets/.test(pythonGuard) && /pg_try_advisory_lock/.test(pythonGuard), 'Python 自动任务必须复用 PostgreSQL API 预算和数据集锁');
assert.ok(/announcement_list/.test(externalGuard) && /announcement_list/.test(pythonGuard)
  && /bond-call-pdf:/.test(pythonGuard) && /return "document"/.test(pythonGuard),
  '交易所公告列表与 PDF 正文必须使用独立接口并发槽位');
assert.ok(/ops\.consume_external_call_budget/.test(externalGuard) && /ops\.consume_external_call_budget/.test(pythonGuard), 'Node/Python 预算扣减必须共用数据库原子函数');
assert.ok(/configured == "0"/.test(pythonGuard) && /production/.test(pythonGuard) && /return configured != "0"/.test(pythonGuard),
  'Python Guard 必须默认开启且生产环境不可关闭');
assert.ok(/BUDGET_WAIT/.test(externalGuard) && /BUDGET_WAIT/.test(orchestrator),
  '内部预算耗尽必须进入等待状态，不得误开来源熔断');
assert.doesNotMatch(bondAnalysis, /IPO_BOND_LIQUIDITY_LIMIT \|\| ['"]5['"]/, '上市流通补全不得默认只处理5只');
assert.doesNotMatch(bondAnalysis, /IPO_BOND_ISSUE_RESULT_LIMIT \|\| ['"]20['"]/, '发行结果补全不得默认只处理20只');
assert.match(hkexIpo, /limit = null/, '港股 IPO 补全默认不得设置固定条数');
assert.match(hkexIpo, /显式批次上限已启用，需后续复核剩余候选/, '港股 IPO 显式批次上限不得伪装成成功');
assert.doesNotMatch(hkexIpo, /documents\.slice\(0,\s*3\)|uniqueParseDocuments\.slice\(0,\s*6\)/,
  '港股招股书不得用固定文档数截断事实补全');
assert.match(hkDailyCoverage, /limit = null/, '港股日线补全默认不得设置固定条数');
assert.match(hkDailyCoverage, /显式批次上限后仍有候选对象，等待后续续跑/, '港股日线显式批次上限必须留下续跑证据');
assert.doesNotMatch(hkexAnnouncement, /HKEX_MAX_PAGES\s*=\s*\d+/, '港交所公告不得设置固定页数上限');
assert.doesNotMatch(cninfoAnnouncement, /CNINFO_MAX_PAGES\s*=\s*\d+/, '巨潮公告不得设置固定页数上限');
assert.doesNotMatch(ipoFetch, /issue_targets\[:\s*3\]|issue_result_targets\[:\s*3\]/,
  '交易所/巨潮发行结果公告不得按固定条数截断');
assert.doesNotMatch(stockAnalysisService, /maxPages\s*=\s*\d+|page\s*<=\s*5|pageNum\s*<=\s*20/,
  '股票公告采集不得在业务函数内写死页数上限');
assert.match(hkDailyCoverage, /const batchSize = fetchImpl \?/, '无批量接口时港股日线必须逐证券处理全部候选');
assert.ok(/JOB_EXTERNAL_CALL_USED/.test(pythonGuard) && /_budget_date_text/.test(pythonGuard)
  && /return \{"total": _run_call_count/.test(pythonGuard), 'Python 必须继承累计调用数且预算日不能使用业务日期');
assert.ok(/setExternalCallCount/.test(externalGuard) && /setExternalCallCount\(message\.context/.test(runnerProcess),
  'Node 子进程必须继承计划实例累计调用数');
assert.ok(/childProcessEnv/.test(bondAnalysis) && /mergeExternalCallStatsFromStderr/.test(bondAnalysis)
  && /childProcessEnv/.test(read('server/services/arbitrageParser.js') + read('server/services/arbitrageDocumentSource.js'))
  && /mergeExternalCallStatsFromStderr/.test(read('server/services/convertibleBondRedemptionSync.js') + read('server/services/arbitrageDocumentSource.js')),
  '历史 Python/PDF 子进程必须继承并回传统一 Guard 的累计调用数');
assert.ok(/JOB_BUDGET_EXCEEDED/.test(ipoHistoryJob) && /error\.code !== 'ENOENT'/.test(ipoHistoryJob)
  && /externalCallCount = structured\.externalCalls/.test(ipoHistoryJob), 'IPO 业务/API错误不得换解释器重跑，且必须透传结构化预算信息');
assert.ok(/isRunBudgetBoundaryError/.test(motiveService)
  && (/holderAttempted = false/.test(motiveService) || /holderDeferredCodes/.test(motiveService) && /isBudgetBoundary/.test(motiveService))
  && /pledgeAttempted = false/.test(motiveService), '下修动机达到批次上限必须顺延而非制造单债失败');
assert.match(motiveService, /syncRevisionMotiveInputs\(\{ businessDate = null, limit = null \}/,
  '下修动机输入默认必须处理全部候选，不能隐藏 2000 条上限');
assert.doesNotMatch(motiveService, /MAX_HOLDER_CALLS_PER_RUN|holderCallsThisRun\s*<\s*\d+/,
  '下修动机输入不得自行设置接口调用条数上限，应由统一 Guard/Runner 止损');
assert.match(redemptionSync, /retryFailed = false, limit = null/,
  '强赎公告重解析默认必须处理全部缓存候选');
assert.doesNotMatch(redemptionSync, /LIMIT \$4.*Math\.max\(1, Number\(limit\) \|\| 2000\)/,
  '强赎公告重解析不得隐藏 2000 条上限');
assert.doesNotMatch(marketService, /endsWith\('\.BJ'\)\)\.slice\(0, 1000\)/,
  '实时行情请求不得自行截断到 1000 个证券');
assert.match(hkIpoSync, /batchSize = null/);
assert.match(hkIpoSync, /continuationRequired: limited/);
assert.ok(/alert_type='failure_warning' AND EXISTS/.test(alertMailer)
  && /alert_type='late' AND EXISTS/.test(alertMailer), '同一计划的预警和下游逾期告警必须归并');
assert.ok(/TEST_DATABASE/.test(testRunner) && /cleanupTestArtifacts/.test(testRunner)
  && /test_guard_%/.test(testRunner) && /cninfo-test/.test(testRunner),
  '全量测试必须使用隔离库，并在前后清理测试专属熔断记录');
assert.ok(/async function resolveCanonicalCode/.test(identitySource)
  && /assetClass === 'convertible_bond'/.test(identitySource)
  && /const info = classifyCode\(code\)/.test(identitySource)
  && /info\.market === 'bj'/.test(identitySource),
  '标准代码解析必须按统一市场规则生成标准代码，不能退化为按历史主档扫描');
assert.ok(/assetClass='stock'/.test(financialArchitecture), '股票标准层不得继续写入 equity 类型');
assert.ok(/fn\(lock\.client, guardResult\)/.test(externalGuard)
  && /closeExternalCircuit\(guardSource, apiName, fingerprint, guardClient, probeToken\)/.test(tushareClient)
  && /}, \{\}, guardClient\)\.catch/.test(tushareClient)
  && /circuitScopeLabel/.test(externalGuard), 'Tushare 请求收尾必须复用数据集锁连接，禁止连接池互等');
assert.ok(/EXTERNAL_CALL_GUARD/.test(read('server/jobs/ipoCalendarRefresh.js')) && /EXTERNAL_CALL_GUARD/.test(read('server/jobs/ipoHistorySync.js')), 'Python 自动任务子进程必须开启外部请求保护');
assert.ok(/UPDATE job_runs[\s\S]*status='failed'/.test(slots) && /locked_until=now\(\)\+/.test(orchestrator), '过期运行记录必须自动回收且活动任务必须续租');
assert.ok(/jobCode: 'holiday_sync'[\s\S]*mayConsumeQuota: true[\s\S]*externalSources: \['tushare'\]/.test(read('server/services/jobDefinitions.js')), '休市日自动同步必须纳入 Tushare 预算保护');
assert.ok(/latest_market_trade_date/.test(stockJob)
  && /lastSuccessDate: evidence\.dataAsOf/.test(stockJob)
  && /const dataAsOf = coreStocks\.length && failed === 0/.test(stockJob)
  && /watermarkNotRequired: coreStocks\.length === 0/.test(stockJob)
  && /partitionCoreTargets\(activeStocks\)/.test(stockJob)
  && /activeStockScope\(stocks, target\.targetDate\)/.test(stockJob), '个股分析成功水位必须来自实际入库，按已核验退市日确定有效目标，无目标时不得误报');
assert.ok(/function hasSkippedSignal\(value\)/.test(orchestrator)
  && /!Array\.isArray\(value\.skipped\) \|\| value\.skipped\.length > 0/.test(orchestrator)
  && /const hasSkipped = hasSkippedSignal\(result\)/.test(orchestrator)
  && /result\.ok === false && !hasSkipped/.test(orchestrator), '空的跳过列表不得把成功任务误判为失败');

(async () => {
  const originalRequest = require('https').request;
  const originalToken = process.env.TUSHARE_TOKEN;
  const guard = budgetGuard;
  const guardPool = require('../db/connection').pool;
  let guardSource;
  process.env.TUSHARE_TOKEN = 'test-token';
  try {
    const https = require('https');
    const clientPath = require.resolve('../services/tushare');
    delete require.cache[clientPath];
    const { tushareQuery } = require('../services/tushare');
    const mock = (statusCode, payload) => {
      https.request = (url, options, callback) => {
        const request = new EventEmitter();
        request.write = () => {};
        request.end = () => {
          const response = new EventEmitter();
          response.statusCode = statusCode;
          response.setEncoding = () => {};
          callback(response);
          response.emit('data', JSON.stringify(payload));
          response.emit('end');
        };
        request.destroy = () => {};
        return request;
      };
    };

    const resetTushareGuards = async () => {
      guard.resetExternalCallGuard();
      await guard.resetExternalCallGuardPersistence('tushare');
      await guard.resetExternalCallGuardPersistence('tushare_backup');
    };

    await resetTushareGuards();
    mock(429, { code: 40203, msg: '频率限制' });
    await assert.rejects(() => tushareQuery('daily'), error => error.code === 'RATE_LIMIT' && error.retryable === false);
    const circuitRows = await require('../db/connection').pool.query(
      `SELECT source,api_name,state FROM ops.external_circuits
        WHERE source=$1 AND token_fingerprint=$2`,
      ['tushare', guard.tokenFingerprint('test-token')]
    );
    assert.strictEqual(circuitRows.rows.find(row => row.api_name === '*'), undefined,
      '单个 Tushare 接口限流不得创建 Token 全局熔断');
    assert.strictEqual(circuitRows.rows.find(row => row.api_name === 'daily')?.state, 'open',
      '限流熔断必须记录到具体接口');
    const budgetColumns = await require('../db/connection').pool.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema='ops' AND table_name='external_call_budgets' AND column_name='circuit_open'`
    );
    assert.strictEqual(budgetColumns.rowCount, 0, '预算表不得继续保存熔断状态');
    const budgetFunction = await require('../db/connection').pool.query(
      `SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname='ops' AND p.proname='consume_external_call_budget'`
    );
    assert.strictEqual(budgetFunction.rowCount, 1, 'Node/Python 必须共用数据库预算原子入口');

    mock(200, { code: 0, data: { fields: ['cal_date'], items: [['20260812']] } });
    const unaffected = await tushareQuery('trade_cal');
    assert.deepStrictEqual(unaffected, { fields: ['cal_date'], items: [['20260812']] },
      'daily 限流不得阻断 trade_cal 等其它接口');

    await resetTushareGuards();
    mock(200, { code: 40101, msg: 'token 无效' });
    await assert.rejects(() => tushareQuery('daily'), error => error.code === 'AUTH_ERROR' && error.retryable === false);
    await require('../services/sourceEndpointPolicy').recordEndpointPermission(
      'tushare', 'primary', '*', guard.tokenFingerprint('test-token'),
      { status: 'available', ok: true, message: '测试恢复' }
    );

    await resetTushareGuards();
    mock(200, { code: 2002, msg: '没有接口访问权限' });
    await assert.rejects(() => tushareQuery('daily'), error => error.code === 'PERMISSION_DENIED' && error.errorType === 'permission' && error.retryable === false);
    await require('../services/sourceEndpointPolicy').recordEndpointPermission(
      'tushare', 'primary', 'daily', guard.tokenFingerprint('test-token'),
      { status: 'available', ok: true, message: '测试恢复' }
    );

    guardSource = `test_guard_${process.pid}_${Date.now()}`;
    await guardPool.query(
      `INSERT INTO ops.data_sources(source_code,source_name,source_type,priority)
       VALUES($1,$1,'test',999) ON CONFLICT(source_code) DO NOTHING`, [guardSource]
    );
    const guardSourceRow = await guardPool.query(
      `SELECT source_id FROM ops.data_sources WHERE source_code=$1`, [guardSource]
    );
    await guardPool.query(
      `INSERT INTO ops.source_endpoint_policies
         (source_id,api_name,credential_profile,official_per_minute_limit,official_daily_limit)
       VALUES($1,'*','anonymous',NULL,NULL),
             ($1,'api_a','anonymous',20,20)
       ON CONFLICT(source_id,api_name,credential_profile) DO UPDATE SET
         official_per_minute_limit=EXCLUDED.official_per_minute_limit,
         official_daily_limit=EXCLUDED.official_daily_limit,
         enabled=true,permission_status='unknown'`, [guardSourceRow.rows[0].source_id]
    );
    let guardedExternalCalls = 0;
    let firstEntered;
    let releaseFirst;
    const firstEnteredPromise = new Promise(resolve => { firstEntered = resolve; });
    const firstFinishedPromise = new Promise(resolve => { releaseFirst = resolve; });
    const firstGuarded = guard.withExternalCallGuard(guardSource, 'dataset-a', '2026-08-15', async () => {
      guardedExternalCalls += 1;
      firstEntered();
      await firstFinishedPromise;
      return 'called';
    });
    await firstEnteredPromise;
    const secondGuarded = guard.withExternalCallGuard(guardSource, 'dataset-a', '2026-08-15', () => Promise.resolve('duplicate'));
    // 让 Node 在等待第一个请求释放锁期间，不把预期的 DATASET_LOCKED 视为未处理拒绝。
    secondGuarded.catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 100));
    releaseFirst();
    const guarded = await Promise.allSettled([firstGuarded, secondGuarded]);
    assert.strictEqual(guarded.filter(item => item.status === 'fulfilled').length, 1, '同一数据集并发只能有一个请求者');
    assert.strictEqual(guarded.find(item => item.status === 'rejected').reason.code, 'DATASET_LOCKED');
    assert.strictEqual(guardedExternalCalls, 1, '同一数据集并发时外部 API 实际调用次数必须为 1');
    await require('../db/connection').pool.query('DELETE FROM ops.external_call_budgets WHERE source=$1', [guardSource]);
    guard.resetExternalCallGuard();
    await guardPool.query(
      `UPDATE ops.source_endpoint_policies SET official_daily_limit=1
       WHERE source_id=(SELECT source_id FROM ops.data_sources WHERE source_code=$1)
         AND api_name='api_a' AND credential_profile='anonymous'`, [guardSource]
    );
    await guard.consumeExternalCall(guardSource, 'dataset-quota-first', null, guardSource, { apiName: 'api_a' });
    await assert.rejects(() => guard.consumeExternalCall(guardSource, 'dataset-b', null, guardSource, { apiName: 'api_a' }), error =>
      error.code === 'BUDGET_WAIT' && error.errorType === 'rate_limit' && Boolean(error.recoverAt),
    '本系统预算耗尽应等待窗口，不得伪装成 Token 熔断');
    const budgetRows = await require('../db/connection').pool.query(
      `SELECT call_count FROM ops.external_call_budgets WHERE source=$1 AND window_type='day'`, [guardSource]
    );
    assert.strictEqual(budgetRows.rows[0].call_count, 1, '每日预算必须跨调用持久化计数');
    const quotaCircuit = await require('../db/connection').pool.query(
      `SELECT api_name,state FROM ops.external_circuits WHERE source=$1 AND token_fingerprint='none'`, [guardSource]
    );
    assert.strictEqual(quotaCircuit.rows.length, 0, '本系统每日预算耗尽不得写入 Token 级熔断');
    await require('../db/connection').pool.query('DELETE FROM ops.external_call_budgets WHERE source=$1', [guardSource]);
    await guardPool.query(
      `DELETE FROM ops.data_sources WHERE source_code=$1`, [guardSource]
    );

    const { pool } = require('../db/connection');
    const { claimSlot, completeSlot, listDueSlots, enqueueManualJob, ensureSlot, syncScheduleSlots, expectedDataDate } = require('../services/jobScheduleSlots');
    assert.strictEqual(expectedDataDate('convertible_bond_valuation_refresh', '2026-02-24'), '2026-02-13', '前一交易日必须跳过春节休市日');
    assert.strictEqual(expectedDataDate('convertible_bond_universe_refresh', '2026-08-24'), '2026-08-21', '周一行情主档应校验上一个交易日');
    const claimTime = new Date(Date.now() - 60 * 1000);
    const claimInsert = await pool.query(
      `INSERT INTO ops.job_schedule_slots(job_code,scheduled_for,business_date,status,next_attempt_at)
       VALUES('market_close:A股',$1,'2099-01-01','pending',$1) RETURNING slot_id`, [claimTime]
    );
    const claimResults = await Promise.all([
      claimSlot(claimInsert.rows[0].slot_id, 'acceptance-worker-a'),
      claimSlot(claimInsert.rows[0].slot_id, 'acceptance-worker-b'),
    ]);
    assert.strictEqual(claimResults.filter(Boolean).length, 1, '两个 Worker 同时领取只能有一个成功');
    await pool.query('DELETE FROM ops.job_schedule_slots WHERE slot_id=$1', [claimInsert.rows[0].slot_id]);

    const manualInsert = await pool.query(
      `INSERT INTO ops.job_schedule_slots(job_code,scheduled_for,business_date,status,next_attempt_at,request_payload)
       VALUES('market_close:A股',$1,CURRENT_DATE,'pending',$1,'{}'::jsonb) RETURNING slot_id`, [claimTime]
    );
    const manualExisting = await enqueueManualJob('market_close:A股');
    assert.strictEqual(String(manualExisting.slot_id), String(manualInsert.rows[0].slot_id), '非强制手动补跑应复用同日可执行计划');
    await pool.query('DELETE FROM ops.job_schedule_slots WHERE slot_id=$1', [manualInsert.rows[0].slot_id]);

    const forcedManualInsert = await pool.query(
      `INSERT INTO ops.job_schedule_slots(job_code,scheduled_for,business_date,status,trigger_type,next_attempt_at,request_payload)
       VALUES('market_close:A股',$1,CURRENT_DATE,'pending','manual_retry',$1,'{"mode":"core","force":true}'::jsonb) RETURNING slot_id`, [claimTime]
    );
    const forcedManualSlot = await ensureSlot('market_close:A股', claimTime, '2099-01-01', 'scheduled', { mode: 'core' });
    assert.strictEqual(forcedManualSlot.request_payload.force, true, '调度同步不得覆盖人工强制补跑标记');
    await pool.query('DELETE FROM ops.job_schedule_slots WHERE slot_id=$1', [forcedManualInsert.rows[0].slot_id]);

    const failedResultInsert = await pool.query(
      `INSERT INTO ops.job_schedule_slots(job_code,scheduled_for,business_date,status,attempt_count,next_attempt_at)
       VALUES('site_analytics_retention',$1,'2099-01-01','running',1,NULL) RETURNING slot_id`, [claimTime]
    );
    const failedResultSlot = await completeSlot(
      failedResultInsert.rows[0].slot_id, 'succeeded', { ok: false, status: 'failed', error: '模拟失败' }, null, null
    );
    assert.strictEqual(failedResultSlot.status, 'failed', '失败结果不得被错误落为 succeeded');
    await pool.query('DELETE FROM ops.job_schedule_slots WHERE slot_id=$1', [failedResultInsert.rows[0].slot_id]);

    const staleInsert = await pool.query(
      `INSERT INTO ops.job_schedule_slots(job_code,scheduled_for,business_date,status,attempt_count,next_attempt_at)
       VALUES('stock_analysis_refresh',$1,'2099-01-01','running',1,NULL) RETURNING slot_id`, [claimTime]
    );
    const staleSlot = await completeSlot(staleInsert.rows[0].slot_id, 'succeeded', { ok: true }, null, null);
    assert.strictEqual(staleSlot.status, 'degraded', '成功但水位落后只能标记 degraded');
    let dueAfterDegraded = [];
    for (let scan = 0; scan < 10; scan++) {
      dueAfterDegraded = await listDueSlots(100);
      assert.ok(!dueAfterDegraded.some(slot => String(slot.slot_id) === String(staleInsert.rows[0].slot_id)), `第 ${scan + 1} 次扫描不得重新执行 degraded`);
    }
    await pool.query('DELETE FROM ops.alert_notifications WHERE slot_id=$1', [staleInsert.rows[0].slot_id]);
    await pool.query('DELETE FROM ops.job_schedule_slots WHERE slot_id=$1', [staleInsert.rows[0].slot_id]);

    // 使用月初且不超过月度任务 24 小时截止线的时间，避免验收测试自己触发漏跑告警。
    const catchupNow = new Date(Date.UTC(2030, 3, 1, 0, 30, 0));
    const catchupStart = new Date(Date.UTC(2030, 3, 1, 0, 0, 0));
    const catchupEnd = new Date(Date.UTC(2030, 3, 2, 0, 0, 0));
    try {
      await syncScheduleSlots(catchupNow);
      const latestOnlyRows = await pool.query(
        `SELECT COUNT(*)::int AS count FROM ops.job_schedule_slots
          WHERE job_code='ipo_calendar_refresh' AND scheduled_for >= $1 AND scheduled_for < $2`,
        [catchupStart, catchupEnd]
      );
      assert.strictEqual(latestOnlyRows.rows[0].count, 1 + ipoReport.additionalSchedules.length,
        'latest_only 补跑窗口按每个已声明时段各生成一个实例');
    } finally {
      const testSlots = await pool.query(
        `SELECT slot_id FROM ops.job_schedule_slots WHERE scheduled_for >= $1 AND scheduled_for < $2`,
        [new Date(catchupStart.getTime() - 31 * 24 * 60 * 60 * 1000), catchupEnd]
      );
      if (testSlots.rows.length) {
        await pool.query('DELETE FROM ops.alert_notifications WHERE slot_id=ANY($1::bigint[])', [testSlots.rows.map(row => row.slot_id)]);
        await pool.query('DELETE FROM ops.job_schedule_slots WHERE slot_id=ANY($1::bigint[])', [testSlots.rows.map(row => row.slot_id)]);
      }
    }

    console.log('job-execution-protection: 状态机、任务契约、估值拆分、Tushare 错误分类和 PostgreSQL API 保护通过');
  } finally {
    require('https').request = originalRequest;
    guard.resetExternalCallGuard();
    await guard.resetExternalCallGuardPersistence('tushare');
    await guard.resetExternalCallGuardPersistence('tushare_backup');
    if (guardSource) {
      await guardPool.query('DELETE FROM ops.data_sources WHERE source_code=$1', [guardSource]).catch(() => {});
    }
    if (originalToken === undefined) delete process.env.TUSHARE_TOKEN;
    else process.env.TUSHARE_TOKEN = originalToken;
    await require('../db/connection').pool.end();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

// 后台人工补跑入口。使用现有任务实现，避免在管理路由里复制业务逻辑。
async function runJobByCode(jobCode, reason = 'manual-retry', businessDate, context = {}) {
  const definition = require('./jobDefinitions').getJobDefinition(jobCode);
  if (definition.disabled) return { ok: false, skipped: true, reason: 'job_disabled', error: definition.disabledReason };
  switch (jobCode) {
    case 'company_financial_incremental_sync':
      {
        const targetTradeDate = context.targetTradeDate || context.targetDate || businessDate;
        return require('../jobs/companyFinancialIncrementalSync').runCompanyFinancialIncrementalSync(reason, {
          ...context,
          targetTradeDate,
          asOfDate: context.asOfDate || targetTradeDate,
        });
      }
    case 'bond_safety_refresh':
      {
        const { expectedDataDate } = require('./jobScheduleSlots');
        const targetTradeDate = expectedDataDate('bond_safety_refresh', businessDate);
        return require('../jobs/bondSafetyRefresh').runBondSafetyRefresh(reason, { targetTradeDate, readOnly: true });
      }
    case 'hk_rate':
      return require('../jobs/hkRate').runHkRateJob({ final: true, targetDate: businessDate });
    case 'nav_snapshot':
      if(context.mode==='cash_income') return require('./cashIncomeQueue').run({...context,targetDate:context.targetDate||businessDate});
      if(context.mode==='reconcile') return require('../jobs/navSnapshot').runNavReconcileJob({ targetDate: context.targetDate || businessDate, fromDate: context.fromDate || null });
      if(context.mode==='replay') return require('../jobs/replayNav').processPendingReplayQueue({ maxAccounts: context.maxAccounts || 50, timeBudgetMs: context.timeBudgetMs || 120000 });
      if(context.throughDate && context.throughDate!==businessDate) throw new Error('净值补算截止日必须匹配原任务业务日');
      return {...await require('../jobs/navSnapshot').runNavSnapshotJob({ targetDate: businessDate,fromDate:context.fromDate||businessDate }),mode:'core'};
    case 'index_baseline':
      return require('../jobs/indexBaseline').runIndexBaselineJob(reason);
    case 'index_recent':
      return require('../jobs/indexBaseline').runIndexRecentJob();
    case 'market_volatility_sync': {
      const marketCycle = require('../jobs/marketVolatilitySync');
      const { shanghaiDateText } = require('./jobReadiness');
      if (reason === 'manual-retry' && context.slotId && businessDate && businessDate < shanghaiDateText()) {
        return marketCycle.revalidateHistoricalMarketVolatility(businessDate);
      }
      return marketCycle.runMarketVolatilitySync(context);
    }
    case 'stock_analysis_refresh':
      return require('../jobs/stockAnalysisRefresh').runStockAnalysisRefresh(reason, {
        ...context,
        targetDate: context.targetDate || businessDate,
      });
    case 'ipo_history_sync':
      return require('../jobs/ipoHistorySync').runIpoHistorySync(reason, businessDate, context);
    case 'hk_trade_rules_sync':
      return require('../jobs/hkTradeRulesSync').runHkTradeRulesSync(reason);
    case 'hk_trade_calendar_sync':
      return require('../jobs/hkTradeCalendarSyncJob').runHkTradeCalendarSync(reason, context);
    case 'hk_ipo_preopen':
      return require('../jobs/hkIpoSync').runHkIpoSync(
        ['subscription_midday', 'subscription_close'].includes(context.mode) ? context.mode : 'preopen',
        reason,
        { ...context, targetDate: context.targetDate || businessDate }
      );
    case 'hk_ipo_postclose':
      return require('../jobs/hkIpoSync').runHkIpoSync('postclose', reason, { ...context, targetDate: context.targetDate || businessDate });
    case 'hk_ipo_enrichment':
      return require('../jobs/hkIpoSync').runHkIpoSync('enrichment', reason, { ...context, targetDate: context.targetDate || businessDate });
    case 'arbitrage_sync':
      {const result=await require('../jobs/arbitrageSync').runArbitrageSync(reason, {...context,targetDate:context.targetDate||businessDate});
      const mode=context.mode==='cash_dividends'?'cash_dividends':context.mode==='stock_swap_settle'?'stock_swap_settle':'core';
      const publishDatasetCodes=mode==='cash_dividends'?['stock_cash_dividend_facts']:mode==='stock_swap_settle'?['stock_swap_settlements']:['arbitrage_cases'];
      return {...result,mode,publishDatasetCodes};}
    case 'arbitrage_reparse': {
      const requestPayload = await require('../repositories/jobScheduleSlotsRepository').readSlotRequestPayload(context.slotId);
      const caseId = Number(requestPayload && requestPayload.caseId);
      if (!Number.isSafeInteger(caseId) || caseId <= 0) {
        return { ok: false, error: '重新解析任务缺少有效事件编号' };
      }
      return require('../jobs/arbitrageReparse').runArbitrageReparse(caseId, reason);
    }
    case 'holiday_sync':
      return require('../jobs/holidaySync').ensureHolidaysCurrent({ businessDate });
    case 'account_price_backfill':
      return require('../jobs/accountPriceBackfill').runAccountPriceBackfill(reason, context);
    case 'site_analytics_retention':
      return require('./siteAnalytics').purgeAnalyticsData();
    case 'site_analytics_rollup':
      return require('./siteAnalyticsRollup').runAnalyticsRollup(context);
    case 'storage_retention':
      return require('./storageRetention').purgeStorageData();
    case 'notification_dispatch':
      return require('../jobs/notificationDispatch').runNotificationDispatch(reason, context);
    case 'convertible_bond_universe_refresh': {
      if (context.mode === 'stock_lifecycle') return require('./convertibleBondAnalysis').syncTrackedStockLifecycle(context.targetCodes);
      const { expectedDataDate } = require('./jobScheduleSlots');
      const targetTradeDate = expectedDataDate('convertible_bond_universe_refresh', businessDate);
      if (process.env.NODE_ENV === 'test' && context.testScenario === 'suspension-failure') {
        return {
          ok: false,
          status: 'partial',
          error: '模拟停牌数据集失败',
          errorCode: 'DATASET_INCOMPLETE',
          errorType: 'data_quality',
          dataAsOf: targetTradeDate,
          failedDatasets: ['stock_suspend_calendar'],
          missingDates: [targetTradeDate],
          publishDatasets: false,
          testRunnerMode: 'suspension-failure',
        };
      }
      if (process.env.NODE_ENV === 'test' && context.testScenario === 'suspension-rate-limit') {
        return {
          ok: false,
          status: 'partial',
          error: '模拟 suspend_d 限流',
          errorCode: 'RATE_LIMIT',
          errorType: 'rate_limit',
          source: 'tushare',
          apiName: 'suspend_d',
          recoverAt: new Date(Date.now() + 60000).toISOString(),
          dataAsOf: targetTradeDate,
          failedDatasets: ['stock_suspend_calendar'],
          missingDates: [targetTradeDate],
          publishDatasets: false,
          testRunnerMode: 'suspension-rate-limit',
        };
      }
      if (process.env.NODE_ENV === 'test' && context.testScenario === 'suspension-success') {
        const { publishDatasetPartition } = require('./datasetPartitions');
        await publishDatasetPartition('stock_suspend_calendar', 'CN', {
          partitionKey: targetTradeDate,
          dataAsOf: targetTradeDate,
          rowCount: 0,
          diagnostics: {
            api_name: 'suspend_d',
            query_status: 'success',
            coverage_status: 'verified_no_suspension',
          },
        });
        return {
          ok: true,
          status: 'succeeded',
          dataAsOf: targetTradeDate,
          trade_date: targetTradeDate,
          failedDatasets: [],
          missingDates: [],
          publishDatasets: false,
          testRunnerMode: 'suspension-only',
          stageComplete: true,
          receivedFailedDatasets: context.failedDatasets || [],
        };
      }
      return require('../services/convertibleBondAnalysis').syncConvertibleBondUniverseWithBackfill(reason, {
        mode:context.mode,
        targetTradeDate,
        failedDatasets: context.failedDatasets || [],
        pendingStages: context.pendingStages || [],
        continuationCount: context.continuationCount,
        initialRemaining: context.initialRemaining,
        lastRemaining: context.lastRemaining,
        noProgressCount: context.noProgressCount,
        continuationMaxBatches: context.continuationMaxBatches,
        continuationStartedAt: context.continuationStartedAt,
        continuationMaxAgeHours: context.continuationMaxAgeHours,
        slotExternalCallsTotal: context.slotExternalCallsTotal,
        slotExternalCallsLimit: context.slotExternalCallsLimit,
        windowDays: context.windowDays,
        slotId: context.slotId,
      });
    }
    case 'convertible_bond_revision_motive_inputs_sync':
      {
        // 凌晨收敛任务把目标交易日（上一交易日）放在 context.businessDate；手工补跑仍用计划业务日。
        // 持有人/质押报告期的目标截止日必须取已收盘的目标日，不能用周六等执行日冒充。
        const motiveDate = context.businessDate || businessDate;
        return require('../services/convertibleBondRevisionMotiveService').syncRevisionMotiveInputs({
          businessDate: motiveDate && /^\d{4}-\d{2}-\d{2}$/.test(String(motiveDate)) ? String(motiveDate) : undefined,
          limit: context.limit,
        });
      }
    case 'convertible_bond_revision_motive_calculate':
      return require('../services/convertibleBondRevisionMotiveService').calculateConvertibleBondRevisionMotiveScores(
        businessDate && /^\d{4}-\d{2}-\d{2}$/.test(String(businessDate)) ? String(businessDate) : undefined
      );
    case 'convertible_bond_announcement_history_sync':
      if(['analysis_inputs','analysis_inputs_targeted'].includes(context.mode)) return require('./convertibleBondAnalysisInputs').syncConvertibleBondAnalysisInputs({
        businessDate,targetCodes:context.targetCodes||[],
      });
      return require('../services/convertibleBondAnalysis').syncConvertibleBondAnnouncementHistories({
        tsCodes: context.tsCodes || context.bondCodes || [],
        fromDate: context.fromDate,
        toDate: businessDate && /^\d{4}-\d{2}-\d{2}$/.test(String(businessDate)) ? String(businessDate) : context.toDate,
        limit: context.limit,
        cachedOnly: false,
        mode: context.mode || 'core',
      });
    case 'convertible_bond_announcement_reparse':
      return require('../services/convertibleBondAnalysis').syncConvertibleBondAnnouncementHistories({
        cachedOnly: true,
        retryFailed: true,
        limit: context.limit,
      });
    case 'classroom_window_backfill': {
      const classroom = require('./classroomPrecheckService');
      const window = {
        startYear: Number(context.startYear || 2011),
        totalRounds: Number(context.totalRounds || 15),
        perIndustryTarget: Number(context.perIndustryTarget || 6),
      };
      const backfill = context.candidatePoolOnly === true ? null : await classroom.runClassroomWindowBackfill({
        ...window,
        industries: Array.isArray(context.industries) ? context.industries : [],
        targetCodes: Array.isArray(context.targetCodes) ? context.targetCodes : [],
        targetIndustryCodes: Array.isArray(context.targetIndustryCodes) ? context.targetIndustryCodes : [],
        limitCodes: context.limitCodes != null ? Number(context.limitCodes) : null,
      });
      const candidatePool = await classroom.refreshPublishedCandidatePool(window);
      const result = backfill || { mode: 'candidate_pool_only' };
      // 补录错误（如估值/停牌同步到 PB 月度汇总失败）必须让任务判失败并保留待续补明细；
      // 不能只看候选池就绪就宣布成功。
      const backfillErrors = Array.isArray(result && result.errors) ? result.errors : [];
      const poolOk = candidatePool.published && candidatePool.ready;
      const ok = poolOk && backfillErrors.length === 0;
      const poolError = poolOk
        ? ''
        : ('候选池未就绪：' + (candidatePool.blockers?.join('；') || candidatePool.reason || '有更新的候选池发布'));
      const retryError = backfillErrors.length
        ? `补录未完成（待续补 ${backfillErrors.length} 项）：` + backfillErrors
          .slice(0, 5)
          .map((item) => `${item.code || '未知证券'} ${item.message || ''}`.trim())
          .join('；')
        : '';
      return {
        ...result,
        candidatePool,
        ok,
        ...(ok ? {} : {
          error: [poolError, retryError].filter(Boolean).join('；'),
          pendingRetry: backfillErrors,
        }),
      };
    }
    case 'convertible_bond_valuation_refresh':
      return require('../jobs/convertibleBondRefresh').runRefreshChain(reason, businessDate);
    case 'convertible_bond_quotes_refresh':
      return require('../jobs/convertibleBondQuotesRefresh').runConvertibleBondQuotesRefresh(reason, {
        ...context,
        businessDate,
      });
    case 'ipo_calendar_refresh': {
      // F-04：08:15 listing_reminders 模式独立派发 A 股新股上市盘前站内提醒，不依赖日报生成且失败可被调度器重试。
      if (context.mode === 'listing_reminders') {
        const res = await require('../application/ipoListingReminderService').dispatchIpoListingReminders({
          ...(context.now ? { now: context.now } : {}),
        });
        return {
          ...res,
          mode: 'listing_reminders',
          status: res.ok ? 'succeeded' : 'failed',
          externalCalls: 0,
          skipDatasetPublication: true,
          publishDatasetCodes: [],
          ...(res.ok ? {} : { error: `新股上市提醒派发存在失败：${(res.errors || []).map(e => e.error).join('; ')}` }),
        };
      }
      const { expectedDataDate } = require('./jobScheduleSlots');
      const targetDate = expectedDataDate('ipo_calendar_refresh', businessDate);
      return require('../jobs/ipoCalendarRefresh').runIpoCalendarRefresh(reason, {
        ...context,
        targetDate,
        businessDate,
      });
    }
    // ===== 波次二凌晨收敛任务（阶段 2/3）：只编排既有 Runner，不复制业务实现 =====
    case 'cn_stock_eod_sync':
      return require('./jobConvergence').runCnStockEodSync(reason, businessDate, context, runJobByCode);
    case 'hk_stock_eod_sync':
      return require('./jobConvergence').runHkStockEodSync(reason, businessDate, context, runJobByCode);
    case 'convertible_bond_eod_sync':
      return require('./jobConvergence').runConvertibleBondEodSync(reason, businessDate, context, runJobByCode);
    case 'exchange_announcements_sync':
      return require('./jobConvergence').runExchangeAnnouncementsSync(reason, businessDate, context, runJobByCode);
    case 'bond_analytics_refresh':
      return require('./jobConvergence').runBondAnalyticsRefresh(reason, businessDate, context, runJobByCode);
    case 'stock_analytics_refresh':
      return require('./jobConvergence').runStockAnalyticsRefresh(reason, businessDate, context, runJobByCode);
    case 'system_retention':
      return require('./jobConvergence').runSystemRetention(reason, businessDate, context, runJobByCode);
    default:
      if (jobCode && jobCode.indexOf('market_close:') === 0) {
        const label = jobCode.slice('market_close:'.length);
        return require('../jobs/marketClose').runMarketCloseByLabel(label, businessDate, context);
      }
      return { ok: false, unsupported: true, error: `暂未开放 ${jobCode} 的安全人工补跑入口` };
  }
}

module.exports = { runJobByCode };

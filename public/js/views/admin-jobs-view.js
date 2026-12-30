// 管理后台定时任务监控视图（2026-12-28 Item 11 拆分自 public/js/admin.js）
// ====== 定时任务监控 ======
const JOB_LABELS = {
  company_financial_incremental_sync: '公司财务增量同步',
  index_baseline: '指数基线补齐',
  index_recent: '指数每日补齐',
  nav_snapshot: '净值快照',
  hk_rate: '港币汇率更新',
  bond_safety_refresh: '可转债安全评分',
  convertible_bond_universe_refresh: '可转债行情同步',
  convertible_bond_redemption_announcement_sync: '可转债强赎公告同步',
  convertible_bond_revision_motive_inputs_sync: '下修动机输入增量同步',
  convertible_bond_revision_motive_calculate: '下修动机评分计算',
  convertible_bond_announcement_history_sync: '可转债下修与转股价公告事实同步',
  convertible_bond_announcement_reparse: '可转债旧公告重新解析',
  convertible_bond_valuation_refresh: '可转债估值预警',
  stock_analysis_refresh: '个股分析刷新',
  stock_selection_daily_cn: 'A股日度选股',
  stock_selection_daily_hk: '港股日度选股',
  stock_selection_weekly_cn: 'A股周度选股',
  stock_selection_weekly_hk: '港股周度选股',
  ipo_calendar_refresh: '打新日历与日报',
  ipo_history_sync: 'IPO事实同步',
  market_volatility_sync: '股市波动指标同步',
  hk_trade_rules_sync: '港股每手股数同步',
  hk_trade_calendar_sync: '港交所交易日历同步',
  hk_ipo_preopen: '港股IPO盘前事实同步',
  hk_ipo_postclose: '港股IPO盘后事实同步',
  hk_ipo_enrichment: '港股IPO官方文件补全',
  arbitrage_sync: '套利公告同步',
  arbitrage_reparse: '套利公告重新解析',
  holiday_sync: '休市日历同步',
  site_analytics_retention: '网站统计数据保留清理',
  site_analytics_rollup: '网站统计日级汇总',
  convertible_bond_quotes_refresh: '可转债盘中共享行情刷新（已停排）',
  storage_retention: '数据库存储保留清理',
  notification_dispatch: '站内通知投递',
  account_price_backfill: '账户补齐行情与持仓基准',
  classroom_window_backfill: '沙盘历史窗口补齐',
  // 波次二凌晨收敛任务（阶段 2/3）：同一批既有业务执行函数在凌晨按序串行，中文名称与旧任务保持可区分。
  cn_stock_eod_sync: 'A股日终与财报指数波动同步',
  hk_stock_eod_sync: '港股日终与财报同步',
  convertible_bond_eod_sync: '可转债主档日线与持有人同步',
  exchange_announcements_sync: '交易所公告统一采集与分发',
  bond_analytics_refresh: '可转债估值与安全评分刷新',
  stock_analytics_refresh: '个股分析与选股轻量归档刷新',
  system_retention: '系统数据保留与投影对账清理',
  manual_backfill: '手动补漏收盘数据',
  manual_holiday_sync: '手动核对休市日历',
  worker_health: '后台任务进程健康监控',
  'external_api:tushare': 'Tushare 外部数据源',
  'external_api:tushare_backup': 'Tushare 备用数据源',
  'external_api:lixinger_official': '理杏仁外部数据源',
};
const JOB_FIELD_LABELS = {
  reason: '执行原因', executable: '执行程序', retryOf: '关联重试', ok: '执行结果', source: '数据来源', bootstrap: '是否首次初始化',
  window_start: '开始日期', window_end: '结束日期', fetched: '获取数量', inserted: '新增数量', refreshed: '更新数量', completed_fields: '已补全字段数',
  first_day: '首日表现', quality: '数据质量', missing_records: '缺少记录数', missing_fields: '缺少字段数', calendar_diff: '日历差异数',
  enrichment: '数据补充', attempted: '尝试处理数', updated: '更新数量', pending: '待处理数量', failed: '失败数量', remaining: '剩余数量',
  cycleMetrics: '波动指标', cnYield: '中债收益率', csi300Pe: '沪深300市盈率', csiAllPe: '中证全指市盈率', hsiPe: '恒生指数市盈率',
  usTreasuryYield: '美国十年期国债收益率', csi300Valuation: '沪深300估值', moneySupply: '货币供应', aShareMarketCap: 'A股市值', m2MarketCap: 'M2市值',
  trade_date: '交易日期', tradeDate: '交易日期', data_as_of: '数据日期', dataAsOf: '数据日期', runId: '执行编号', detail: '说明', error: '错误',
  count: '数量', total: '总数', saved: '写入数量', synced: '同步数量', skipped: '跳过数量', errors: '错误数量', message: '说明', output: '执行日志',
  recorded: '记录数量', accounts: '账户数量', missingDates: '缺少日期', rate: '汇率', expected: '目标日期', last: '最新日期', previous: '上次执行',
  days: '交易日数量', recovered: '恢复数量', result: '同步结果', label: '任务类别', modelVersion: '模型版本', incomplete: '数据是否不完整',
  status: '状态', caseId: '事件编号', parse_pending: '待解析数量', parse_exhausted: '解析失败数量', unsupported: '是否支持',
  // 任务/选股类结果（#101）：避免未登记字段一律显示「任务信息」。
  job: '任务', jobCode: '任务', job_code: '任务', mode: '任务模式', market: '市场',
  periodType: '报告周期', periodKey: '报告期', periodStart: '周期开始', periodEnd: '周期结束',
  asOfDate: '数据日期', shadow: '影子批次', qualityStatus: '数据质量', businessStatus: '业务状态',
  pendingCount: '待补数量', qualityReasons: '影响质量的原因', readinessStatus: '就绪状态',
  publishDatasets: '是否发布数据集', publishDatasetCodes: '本次更新的数据', publish_dataset_codes: '本次更新的数据', stageComplete: '阶段是否完成',
  stageCompletedKind: '阶段结果', continuationRequired: '是否需要续批', nextCheckAt: '下次复查时间',
  pendingStages: '待完成步骤', waitReason: '等待原因', waitReasons: '等待原因', missingDatasets: '缺少的数据',
  selectionRunId: '选股批次编号', published: '是否已发布', targetDate: '目标日期', target_trade_date: '目标日期',
  continuationCount: '已续批次数', continuationMaxBatches: '续批次数上限', noProgressCount: '连续无进展次数',
  slotExternalCallsTotal: '本槽位外部请求数', slotExternalCallsLimit: '本槽位请求上限',
  lastRemaining: '剩余数量', datasetDiagnostics: '数据集明细', failedDatasets: '失败的数据集',
  waitContext: '等待范围', pendingObjects: '待补对象', queryStatus: '查询状态', coverageStatus: '覆盖状态',
  partition_row_count: '分区行数', quality_status: '数据质量状态', query_status: '查询状态', coverage_status: '覆盖状态',
  run_id: '执行编号', period_type: '报告周期', period_key: '报告期', is_shadow: '是否影子批次',
  stage_completed_kind: '阶段结果', zeroSelection: '是否零入选', selectionPending: '选股待补数量',
  membershipPending: '成分待补数量', publishedFormal: '是否正式发布', publicationFailed: '发布是否失败',
  nextSelectionRecheckAt: '选股下次复查时间', datasetCode: '数据集代码', businessDate: '业务日期',
  // 后台结果中常见的内部子结构（字段名/分区名）也必须有中文名，不能裸露在业务列表。
  repoDailyRates: '逆回购日利率', analysis_inputs: '可转债资料输入',
  stock_selection_daily_cn: 'A股日度选股分区', stock_selection_daily_hk: '港股日度选股分区',
  stock_selection_weekly_cn: 'A股周度选股分区', stock_selection_weekly_hk: '港股周度选股分区',
  selection_daily_cn: 'A股日度选股', selection_daily_hk: '港股日度选股',
  selection_weekly_cn: 'A股周度选股', selection_weekly_hk: '港股周度选股',
};
// 生产后台任务高频返回的状态/原因码 → 直白中文（F-05）。
// 同一份映射同时供精确值匹配（JOB_VALUE_LABELS）与自由文本整词替换
// （JOB_TEXT_CODE_LABELS）复用，避免 non_trading_day、verified_no_change、
// circuit_open 等内部码裸露在业务列表。
const JOB_REASON_CODE_LABELS = {
  non_trading_day: '非交易日跳过', skipped_non_trading_day: '非交易日跳过',
  market_closed: '未开市或已休市', market_closed_or_unknown: '未开市或休市状态未知', market_not_closed: '尚未收盘',
  verified_no_change: '已核验无新增变化', no_new_data: '无新增数据',
  no_change: '无变化', no_changes: '无变化',
  circuit_open: '数据源接口临时熔断', source_circuit_open: '数据源接口临时熔断',
  rate_limited: '触发上游限流，等待恢复', rate_limit: '触发上游限流，等待恢复',
  timeout: '执行超时', slot_timeout: '执行超时',
  not_run: '本阶段未执行', no_missing_data: '没有缺失数据', coverage_ok: '数据覆盖已满足',
  no_market_data: '没有行情数据', no_verified_rows: '没有可核验数据',
  historical_target_unsupported: '不支持历史目标日期', future_target_unsupported: '不支持未来目标日期',
  invalid_target_date: '目标日期无效', invalid_target_codes: '目标代码无效', target_records_not_found: '未找到目标记录',
  missing_scope: '缺少账户或对象范围', invalid_trade_date: '交易日期无效',
  today_close_flow: '当日收盘流程处理中', expected_close_date_unknown: '预计收盘日期未知',
  shared_close_conflict: '共享收盘数据冲突', local_close_not_final: '本地收盘尚未确认',
  shared_close_write_rejected: '共享收盘写入被拒绝', local_close_conflict: '本地收盘数据冲突',
  close_price_check_failed: '收盘价校验失败', settlement_failed: '结算失败', version_conflict: '版本冲突',
  script_missing: '任务脚本缺失', no_pending_candidates: '没有待处理候选', not_requested: '本次未请求',
  source_missing: '数据源未登记', invalid_range: '日期范围无效', empty_rows: '返回数据为空',
  invalid_bond_code: '转债代码无效', invalid_code: '代码无效', publish_error: '发布失败', not_published: '尚未发布',
  insufficient_candidates: '候选标的不足', market_data_missing: '行情数据缺失',
  market_pb_not_below_threshold: '市场PB未低于阈值', selection_market_required: '缺少选股市场',
  selection_quarter_unresolved: '选股季度未确定', confirmed_delisted: '已确认退市',
  not_current_listed_bond_underlying: '非当前上市转债正股', upstream_row_limit_reached: '上游返回行数达到上限',
  premium_fields_missing: '缺少溢价率字段', insufficient_bond_count: '转债数量不足', insufficient_coverage: '数据覆盖率不足',
  not_registered: '数据集未登记', partition_key_required: '缺少分区键', dynamic_signal_degraded: '动态信号降级',
  empty_or_no_date: '数据为空或缺少日期', slot_not_running: '任务槽位未运行', batch_not_running: '批次未运行',
  stale: '数据已过期', exhausted: '已达最大尝试次数', validated: '校验通过', permission_denied: '权限不足',
  bond_redemption_events: '可转债强赎事件', bond_announcements: '可转债公告分发',
  DOCUMENT_CACHE_MISS: '公告附件缓存缺失', DATASET_INCOMPLETE: '数据集未完整发布',
  daily: 'A股日线行情', stock_basic: 'A股股票主档',
  external_api_interface_failover: '外部数据源主备切换', external_api_switch: '外部数据源模式切换',
};
const JOB_VALUE_LABELS = {
  scheduled: '定时执行', startup_catchup: '启动补跑', manual_retry: '人工补跑', auto_retry: '自动重试', locked: '已有同类任务运行', already_running: '已有同类任务运行',
  already_initialized: '已经完成初始化', cached: '使用已缓存结果', not_configured: '未配置，已跳过', in_process: '已有进程运行', fresh: '数据已是最新',
  'retry-after-failure': '失败后重试', no_missing: '没有缺失数据', no_nav: '没有净值记录', not_due: '尚未到执行时间', job_runs: '任务执行记录',
  'tushare.new_share': 'Tushare 新股接口', tushare: 'Tushare 数据接口', tencent: '腾讯行情接口', tushare_close: 'Tushare 收盘数据',
  // 市场、周期、状态与内部原因码 → 直白中文
  CN: 'A股', HK: '港股', US: '美股', CN_A: 'A股', HK_STOCK: '港股',
  selection_daily: '日度选股', selection_weekly: '周度选股', selection_quarterly: '季度选股',
  selection_inputs: '选股输入数据核对', selection_shadow: '选股影子评估',
  stock_selection_daily_cn: 'A股日度选股', stock_selection_daily_hk: '港股日度选股',
  stock_selection_weekly_cn: 'A股周度选股', stock_selection_weekly_hk: '港股周度选股',
  repoDailyRates: '逆回购日利率', analysis_inputs: '可转债资料输入',
  daily_recorded: '日度结果已记录', weekly_published: '周度结果已发布', shadow_evaluated: '影子结果已评估',
  no_eligible_member: '没有符合条件的标的', zero_selection: '零入选',
  partial: '部分完成', succeeded: '成功', failed: '失败', blocked: '已阻塞', running: '运行中', pending: '待运行',
  degraded: '降级', skipped: '已跳过', waiting_external: '等待外部数据', waiting_readiness: '等待数据就绪',
  passed: '通过', not_required: '不需要校验', verified: '已核验', gaps_pending: '仍有缺口',
  insufficient_data: '数据不足', not_ready: '数据尚未就绪', ready: '数据已就绪', unknown: '未知',
  selection_not_ready: '选股数据尚未就绪', selection_not_publishable: '选股结果暂不可发布',
  pending_objects_in_ranking_pool: '排名池中仍有待补对象',
  selection_period_computation: '报告期选股计算',
  week: '周度', day: '日度', quarter: '季度',
  released: '已正式发布', preview_only: '仅预览（未发布）', shadow_only: '仅影子结果',
  target_date_required: '缺少目标日期',
  local_derived: '本地推算', lixinger_native: '理杏仁原生',
  success: '成功', available: '可用', source_not_disclosed: '来源未披露',
};
Object.assign(JOB_VALUE_LABELS, JOB_REASON_CODE_LABELS);
// 线上反馈 #126：任务详情要用大白话说清「这个任务干什么」和「服务哪个模块」，
// 不能再出现「其他后台任务」这种看不出用途的占位文案。
const JOB_PURPOSE = {
  company_financial_incremental_sync: ['个股分析与选股', '给个股补齐最新财报数据，供财务三表、估值和选股使用'],
  index_baseline: ['市场基准', '补齐历史指数点位，作为收益对比和估值的分母'],
  index_recent: ['市场基准', '每个交易日补最新指数点位，供收益对比使用'],
  nav_snapshot: ['持仓与收益', '收盘后记录账户净值和总资产，收益曲线和盈亏概览都按它计算'],
  hk_rate: ['持仓与收益', '更新港币汇率，港股持仓折算成人民币时使用'],
  bond_safety_refresh: ['可转债安全性', '重算全部可转债的安全性评级和风险标签'],
  convertible_bond_universe_refresh: ['可转债行情', '同步可转债主档和每日行情价格'],
  convertible_bond_redemption_announcement_sync: ['强赎监控', '抓取强赎公告并更新强赎进度'],
  convertible_bond_revision_motive_inputs_sync: ['下修监控', '收集下修动机判断所需的输入数据'],
  convertible_bond_revision_motive_calculate: ['下修监控', '计算下修动机评分'],
  convertible_bond_announcement_history_sync: ['下修监控', '同步下修和转股价调整的公告事实'],
  convertible_bond_announcement_reparse: ['下修监控', '重新解析旧的转债公告，修正历史结论'],
  convertible_bond_valuation_refresh: ['可转债估值', '刷新可转债估值和估值预警'],
  stock_analysis_refresh: ['个股分析', '刷新单只股票的分析数据和快照'],
  stock_selection_daily_cn: ['A股选股', '按当日数据生成 A股候选组合'],
  stock_selection_daily_hk: ['港股选股', '按当日数据生成港股候选组合'],
  stock_selection_weekly_cn: ['A股选股', '生成 A股周度正式组合'],
  stock_selection_weekly_hk: ['港股选股', '生成港股周度正式组合'],
  ipo_calendar_refresh: ['打新日历', '更新新股申购日历和打新日报'],
  ipo_history_sync: ['打新', '同步 IPO 历史事实数据'],
  market_volatility_sync: ['市场周期', '同步市场波动率等周期指标'],
  hk_trade_rules_sync: ['港股交易规则', '同步港股每手股数等交易规则'],
  hk_trade_calendar_sync: ['交易日历', '同步港交所交易日历'],
  hk_ipo_preopen: ['港股打新', '盘前同步港股新股申购事实'],
  hk_ipo_postclose: ['港股打新', '盘后同步港股新股配发和上市结果'],
  hk_ipo_enrichment: ['港股打新', '补全港股新股的官方招股文件信息'],
  arbitrage_sync: ['套利机会', '同步港交所和巨潮的套利相关公告'],
  arbitrage_reparse: ['套利机会', '重新解析套利公告条款'],
  holiday_sync: ['交易日历', '同步每年的休市日'],
  site_analytics_retention: ['站点统计', '清理过期的网站访问统计'],
  site_analytics_rollup: ['站点统计', '把每小时访问统计汇总成按日记录，方便查看长期趋势'],
  convertible_bond_quotes_refresh: ['可转债行情（已停排历史任务）', '原盘中定时刷新任务，已停排；现改为打开上市可转债列表时按需自动刷新'],
  classroom_window_backfill: ['模拟沙盘', '补齐模拟沙盘历史行情窗口，供练习回放使用'],
  storage_retention: ['系统维护', '清理过期的数据库存储数据'],
  notification_dispatch: ['站内通知', '把产生的通知投递给对应账号'],
  account_price_backfill: ['持仓与收益', '补账户缺失的行情和持仓基准数据'],
  cn_stock_eod_sync: ['A股日终与市场周期', '交易日次日 01:00 同步 A股全市场日线与 PE/PB 估值、公司财报、主要指数及市场周期波动指标'],
  hk_stock_eod_sync: ['港股日终与选股估值', '港股交易日次日 01:15 同步港股全市场当日 K 线与 PB 估值、财报、交易日历及每手规则'],
  convertible_bond_eod_sync: ['可转债日终', '交易日次日 01:30 同步可转债主档、日线与下修持有人/质押数据'],
  exchange_announcements_sync: ['公告中心（含套利/打新）', '交易日次日 01:45 同步转债/IPO/套利公告与分红换股；周一/节后首日 01:45 补扫周末套利公告；交易日 17:30/19:30 供打新日报前置分区'],
  bond_analytics_refresh: ['可转债分析', '交易日次日 02:30 刷新可转债估值和安全评分'],
  stock_analytics_refresh: ['个股分析与选股归档', '交易日次日 02:30 刷新 A股与港股个股分析并生成选股轻量归档'],
  system_retention: ['系统维护', '每日 04:00 清理过期数据并抽样核对市净率月度汇总'],
  manual_backfill: ['手动操作', '人工触发补漏收盘数据'],
  manual_holiday_sync: ['手动操作', '人工核对并更新休市日历'],
  worker_health: ['后台任务进程', '监控独立后台任务进程心跳是否按时更新'],
};
function jobPurpose(job) {
  if (!job) return null;
  if (JOB_PURPOSE[job]) return JOB_PURPOSE[job];
  if (job.indexOf('market_close:') === 0) {
    return ['收盘数据', '收盘后补齐' + job.slice('market_close:'.length) + '的当日收盘价'];
  }
  return null;
}
function jobLabel(job) {
  if (!job) return '—';
  if (JOB_LABELS[job]) return JOB_LABELS[job];
  if (job.indexOf('market_close:') === 0) return job.slice('market_close:'.length) + '收盘数据';
  if (job.indexOf('external_api:') === 0) {
    const provider = job.slice('external_api:'.length);
    if (provider === 'tushare') return 'Tushare 外部数据源';
    if (provider === 'tushare_backup') return 'Tushare 备用数据源';
    if (provider.indexOf('lixinger') === 0) return '理杏仁外部数据源';
    return '外部数据源（' + provider + '）';
  }
  // 未登记中文名时显示原始任务代码，避免用「其他后台任务」掩盖真实身份
  return job;
}
// 同名任务一天会按子模式裂出多个槽位（方案 5.5）：只显示 jobLabel 无法分辨用途。
// 槽位名称显式拼接中文子模式与市场，不改任何 job_code 与排程时刻。
const JOB_MODE_LABELS = {
  core: '', selection_archive_light: '选股轻量归档', selection_periodic: '选股周期归档',
  selection_daily: '日度选股', selection_weekly: '周度选股', selection_quarterly: '季度选股',
  selection_preview: '预览试算', selection_backtest: '历史回测', selection_inputs: '选股输入核对',
  stock_analysis_hk: '港股', calendar: '公告日历', analysis_inputs: '可转债资料输入',
  cash_dividends: '现金分红', stock_swap_settle: '换股结算', enrichment: '资料补全',
  prediction_ready: '上市前预测', subscription_midday: '午间申购', subscription_close: '收盘申购',
  weekend_arbitrage: '周末套利公告', ipo_evening: '打新傍晚前置', ipo_evening_enrichment: '打新首日资料补全',
};
const JOB_MODE_MARKETS = { CN: 'A股', HK: '港股' };
function formatSlotDisplayName(slot) {
  if (!slot) return '—';
  if (typeof slot === 'string') return jobLabel(slot);
  const jobCode = slot.job_code || slot.job || '';
  const base = jobLabel(jobCode);
  const payload = slot.request_payload || slot.payload || {};
  const mode = String(payload.mode || slot.mode || '').trim();
  const market = String(payload.market || slot.market || '').trim().toUpperCase();
  const modeLabel = JOB_MODE_LABELS[mode] || '';
  const marketLabel = JOB_MODE_MARKETS[market] || '';
  const parts = [];
  if (modeLabel) parts.push(modeLabel);
  if (marketLabel && marketLabel !== modeLabel) parts.push(marketLabel);
  if (!parts.length) return base;
  return base + '（' + parts.join(' · ') + '）';
}
function jobTriggerLabel(trigger) { return JOB_VALUE_LABELS[trigger] || (trigger ? '系统触发' : '—'); }
function jobActionLabel(action) {
  return { job_validate: '重新校验', job_retry: '人工补跑', job_acknowledge: '确认任务异常', job_alert_resend: '重发告警', job_alert_acknowledge: '确认告警' }[action] || (action ? '系统操作' : '—');
}
function jobStatusLabel(status) {
  if (status === null || status === undefined || status === '') return '—';
  return { done: '成功', succeeded: '成功', auto_retry_succeeded: '已自动重试成功', partial: '部分完成', failed: '失败', running: '运行中', pending: '待运行', blocked: '已阻塞', degraded: '降级', skipped: '已跳过', sent: '已发送', resolved: '已恢复', acknowledged: '已确认', sending: '发送中', send_failed: '发送失败', waiting_external: '等待外部数据', waiting_readiness: '等待数据就绪', waiting_lock: '等待共享行情', waiting_retry: '等待自动重试' }[status]
    || JOB_VALUE_LABELS[status]
    || (typeof status === 'string' ? translateJobText(status) : String(status));
}
function jobFieldLabel(field) { return JOB_FIELD_LABELS[field] || ''; }
const JOB_TEXT_CODE_LABELS = {
  pending_objects_in_ranking_pool: '排名池中仍有待补对象',
  selection_period_computation: '报告期选股计算',
  selection_not_publishable: '选股结果暂不可发布',
  selection_not_ready: '选股数据尚未就绪',
  selection_inputs: '选股输入数据核对',
  selection_daily: '日度选股',
  selection_weekly: '周度选股',
  selection_quarterly: '季度选股',
  insufficient_data: '数据不足',
  waiting_readiness: '等待数据就绪',
  waiting_external: '等待外部数据',
  waiting_lock: '等待共享行情',
  waiting_retry: '等待自动重试',
  auto_retry_succeeded: '已自动重试成功',
  target_date_required: '缺少目标日期',
  source_not_disclosed: '来源未披露',
  gaps_pending: '仍有缺口',
  preview_only: '仅预览（未发布）',
  shadow_only: '仅影子结果',
  shadow_evaluated: '影子结果已评估',
  daily_recorded: '日度结果已记录',
  weekly_published: '周度结果已发布',
  no_eligible_member: '没有符合条件的标的',
  stage_completed_kind: '阶段结果',
  publish_dataset_codes: '本次更新的数据',
  stock_selection_daily_cn: 'A股每日选股结果', stock_selection_daily_hk: '港股每日选股结果',
  bond_redemption_events: '可转债强赎事件', bond_announcements: '可转债公告分发',
  DOCUMENT_CACHE_MISS: '公告附件缓存缺失', DATASET_INCOMPLETE: '数据集未完整发布',
  'external_api:tushare': 'Tushare 外部数据源', 'external_api:lixinger_official': '理杏仁外部数据源',
  stock_selection_weekly_cn: 'A股每周选股结果', stock_selection_weekly_hk: '港股每周选股结果',
  repoDailyRates: '逆回购日利率', analysis_inputs: '可转债资料输入',
  prediction_ready: '上市前预测准备',
  listing_reminders: '新股上市盘前提醒',
  enrichment: '资料补全',
  core: '核心数据同步',
  non_trading_window: '当前不在交易时段，已跳过本次执行',
  DATASET_LOCKED: '同一数据集正在被其他后台任务使用',
  DATASET_INCOMPLETE: '数据尚未补齐，本阶段未完成',
  JOB_FAILED: '任务执行失败',
  skipDatasetPublication: '跳过数据发布标记',
};
  if (typeof window !== 'undefined' && window.SiteAnalyticsCatalog && window.SiteAnalyticsCatalog.LABELS && window.SiteAnalyticsCatalog.LABELS.datasets) {
    Object.assign(JOB_VALUE_LABELS, window.SiteAnalyticsCatalog.LABELS.datasets);
    Object.assign(JOB_TEXT_CODE_LABELS, window.SiteAnalyticsCatalog.LABELS.datasets);
  }
Object.assign(JOB_TEXT_CODE_LABELS, JOB_REASON_CODE_LABELS);
function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
// 只替换完整词边界内的内部码；禁止把 stock_selection_daily_hk 的中间子串
// selection_daily 单独替换成「日度选股」，也不得破坏 SQL 表名如 core.instruments（F-03/F-05）。
function replaceWholeCode(text, code, label) {
  const matcher = new RegExp('(^|[^A-Za-z0-9_.])' + escapeRegExp(code) + '(?![A-Za-z0-9_.])', 'g');
  return text.replace(matcher, function (all, prefix) { return prefix + label; });
}
// 后台任务常见技术错误 → 中文大白话（反馈 #108/#315）。这里只处理可稳定识别的
// 完整句式/错误码；未命中的原文继续原样保留，并可在折叠的原始技术详情中查看。
function replaceTechnicalErrorText(text) {
  return String(text || '')
    .replace(/(^|[\s:：;；，,（(])(market_close:LOF\/ETF|market_close:[^/\s#、，,]+|[a-z0-9_:]+)\/([a-z0-9_]+)\s*未登记可跳过发布，不能以\s*skipDatasetPublication\s*绕过发布门禁/gi, function (all, prefix, job, stage) {
      const jobText = JOB_LABELS[job] || (job.indexOf('market_close:') === 0 ? jobLabel(job) : '该后台任务');
      const stageText = (stage === 'core' ? '核心数据同步' : '') || JOB_MODE_LABELS[stage] || JOB_TEXT_CODE_LABELS[stage] || stage;
      return prefix + '「' + jobText + '」（' + stageText + '）未允许跳过数据发布，已阻止绕过发布检查';
    })
    .replace(/\bskipDatasetPublication\b/g, '跳过数据发布标记')
    .replace(/\bnon_trading_window\b/gi, '当前不在交易时段，已跳过本次执行')
    .replace(/\bDATASET_LOCKED\b/g, '同一数据集正在被其他后台任务使用')
    .replace(/\bDATASET_INCOMPLETE\b/g, '数据尚未补齐，本阶段未完成')
    .replace(/\bJOB_FAILED\b/g, '任务执行失败')
    .replace(/\bprediction_ready\s*阶段未完成/g, '上市前预测准备阶段未完成')
    .replace(/job child process exited (?:null|undefined) without result/gi, '后台任务子进程异常退出，没有返回执行结果')
    .replace(/job child process exited (-?\d+) without result/gi, function (all, code) {
      return '后台任务子进程异常退出（退出码 ' + code + '），没有返回执行结果';
    })
    .replace(/child process exited with code (-?\d+)/gi, function (all, code) {
      return '子进程异常退出（退出码 ' + code + '）';
    })
    .replace(/spawn\s+([^\s]+)\s+ENOENT/gi, '启动任务程序失败：找不到可执行文件')
    .replace(/spawn\s+([^\s]+)\s+EACCES/gi, '启动任务程序失败：没有执行权限')
    .replace(/Cannot find module ['"]([^'"]+)['"]/gi, '缺少运行依赖：$1')
    .replace(/\bENOENT\b/gi, '文件或目录不存在')
    .replace(/\bEACCES\b/gi, '没有文件访问权限')
    .replace(/ENOSPC: no space left on device/gi, '磁盘空间不足，无法继续写入')
    .replace(/JavaScript heap out of memory|FATAL ERROR: Reached heap limit|out of memory/gi, '内存不足，程序被中止')
    .replace(/(?:connect\s+)?ETIMEDOUT/gi, '连接上游服务超时')
    .replace(/(?:connect\s+)?ECONNREFUSED/gi, '连接被拒绝，目标服务可能未启动')
    .replace(/(?:connect\s+)?ECONNRESET|socket hang up/gi, '网络连接被中断')
    .replace(/getaddrinfo ENOTFOUND\s*([^\s]*)/gi, '域名解析失败，请检查网络')
    .replace(/\bfetch failed\b/gi, '网络请求失败')
    .replace(/timeout of (\d+)ms exceeded/gi, function (all, ms) {
      return '请求超时（超过 ' + Math.max(1, Math.round(Number(ms) / 1000)) + ' 秒）';
    })
    .replace(/Task timed out after ([\d.]+) seconds?/gi, function (all, seconds) {
      return '任务执行超时（超过 ' + seconds + ' 秒）';
    })
    .replace(/canceling statement due to statement timeout/gi, '数据库查询超时')
    .replace(/duplicate key value violates unique constraint/gi, '写入重复数据（唯一约束冲突）')
    .replace(/null value in column "[^"]+" violates not-null constraint/gi, '必填字段缺失，无法写入数据库')
    .replace(/violates check constraint "[^"]+"/gi, '数据不符合数据库校验规则')
    .replace(/deadlock detected/gi, '数据库死锁，本次执行已中断')
    .replace(/too many clients already/gi, '数据库连接数已满，请稍后重试')
    .replace(/Connection terminated unexpectedly/gi, '数据库连接意外中断')
    .replace(/password authentication failed/gi, '数据库账号或密码不正确')
    .replace(/relation "[^"]+" does not exist/gi, '数据库表不存在，可能尚未完成迁移')
    .replace(/column "[^"]+" does not exist/gi, '数据库字段不存在，可能尚未完成迁移')
    .replace(/invalid input syntax for type/gi, '数据格式不正确，无法写入数据库')
    .replace(/Unexpected token .* in JSON|Unexpected end of JSON input/gi, '返回内容不是有效 JSON（可能收到错误页面）')
    .replace(/Cannot read propert(?:y|ies) of (?:undefined|null)/gi, '程序读取到空数据（内部字段缺失）')
    .replace(/Cannot set propert(?:y|ies) of (?:undefined|null)/gi, '程序写入空对象失败（内部字段缺失）')
    .replace(/is not a function/gi, '程序内部调用异常')
    .replace(/is not defined/gi, '程序内部变量未定义')
    .replace(/Invalid login|535 Authentication failed|535 5\.7\.8/gi, '邮箱登录失败，SMTP 授权码可能已失效')
    .replace(/\bHTTP (50[0234])\b/gi, function (all, code) { return '上游服务暂时不可用（HTTP ' + code + '）'; })
    .replace(/Request failed with status code (\d{3})/gi, function (all, code) {
      return '上游接口返回错误（HTTP ' + code + '）';
    });
}
function jobErrorTypeLabel(type) {
  const key = String(type || '').trim();
  if (!key) return '';
  const labels = {
    Error: '程序异常', TypeError: '数据类型异常', ReferenceError: '程序引用异常',
    RangeError: '数值范围异常', SyntaxError: '数据格式异常', URIError: '地址格式异常',
    TimeoutError: '执行超时', JobTimeout: '执行超时', AbortError: '执行被中止',
    HTTPError: '上游接口错误', FetchError: '网络请求失败', DatabaseError: '数据库操作失败',
    QueryError: '数据库查询失败', ValidationError: '数据校验失败',
  };
  if (labels[key]) return labels[key];
  const lower = key.toLowerCase();
  if (/timeout|timedout/.test(lower)) return '执行超时';
  if (/network|fetch|socket|econn/.test(lower)) return '网络请求失败';
  if (/database|sql|query|postgres/.test(lower)) return '数据库操作失败';
  if (/validation|invalid/.test(lower)) return '数据校验失败';
  return '程序异常';
}
function jobErrorHtml(value, limit) {
  const raw = value == null ? '' : String(value).trim();
  if (!raw) return '无';
  const translated = jobDisplayText(raw, limit);
  return escapeHtml(translated)
    + '<details class="job-result-raw job-error-raw"><summary>查看原始技术详情</summary><pre>'
    + escapeHtml(raw) + '</pre></details>';
}
function translateJobText(value) {
  let text = replaceTechnicalErrorText(String(value || ''))
    .replace(/\bmarket_close:LOF\/ETF#(\d+)/g, function (all, id) { return jobLabel('market_close:LOF/ETF') + '#' + id; })
    .replace(/\bmarket_close:LOF\/ETF(?![A-Za-z0-9_])/g, function () { return jobLabel('market_close:LOF/ETF'); })
    .replace(/\bmarket_close:([^#、，\s/]+)#(\d+)/g, function (all, market, id) { return jobLabel('market_close:' + market) + '#' + id; })
    .replace(/\bmarket_close:([^#、，\s/]+)/g, function (all, market) { return jobLabel('market_close:' + market); });
  Object.keys(JOB_LABELS).forEach(function (code) {
    text = text.split(code + '#').join(JOB_LABELS[code] + '#');
    text = replaceWholeCode(text, code, JOB_LABELS[code]);
  });
  Object.keys(JOB_TEXT_CODE_LABELS)
    .sort(function (a, b) { return b.length - a.length; })
    .forEach(function (code) {
      text = replaceWholeCode(text, code, JOB_TEXT_CODE_LABELS[code]);
    });
  return text
    .replace(/\bparse_pending\b/g, '待解析数量')
    .replace(/\bparse_exhausted\b/g, '解析失败数量')
    .replace(/\bscheduled\b/g, '定时执行')
    .replace(/\bacceptance_recheck_2\b/g, '验收复核第2次')
    .replace(/\bacceptance_recheck\b/g, '验收复核')
    .replace(/\bhkex\b/g, '港交所')
    .replace(/\bcninfo\b/g, '巨潮资讯')
    .replace(/\berrors\b/g, '错误数量')
    .replace(/\bmodel=/g, '模型版本：')
    .replace(/\breason=/g, '执行原因：')
    .replace(/\btrade_date=/g, '交易日期：')
    .replace(/\bwindow_start=/g, '开始日期：')
    .replace(/\bwindow_end=/g, '结束日期：')
    .replace(/\/opt\/portfolio\/[^\s|]+/g, 'Python 任务程序')
    .replace(/\balready_running\b/g, '已有同类任务运行')
    .replace(/\bnot_configured\b/g, '未配置，已跳过')
    .replace(/\bPermission denied\b/gi, '权限不足');
}
function jobValueLabel(value, field) {
  if (value === null || value === undefined || value === '') return '';
  if (field === 'ok') return value ? '成功' : '失败';
  if (field === 'bootstrap') return value ? '是' : '否';
  if (field === 'executable') return 'Python 数据同步程序';
  if (field === 'output') return '程序执行日志已完成（详细日志不在页面展开）';
  if (field === 'status') return jobStatusLabel(String(value));
  if (field === 'qualityStatus' || field === 'quality_status') {
    return { passed: '通过', partial: '部分可用', failed: '未通过', unknown: '未知' }[value] || jobValueLabel(value, '');
  }
  if (field === 'businessStatus') {
    return { sufficient: '数据充足', partial: '部分可用', insufficient_data: '数据不足' }[value] || jobValueLabel(value, '');
  }
  if (field === 'readinessStatus') {
    return { ready: '数据已就绪', not_ready: '数据尚未就绪' }[value] || jobValueLabel(value, '');
  }
  if (field === 'queryStatus' || field === 'query_status') {
    return { success: '成功', failed: '失败', partial: '部分完成', not_run: '本阶段未执行', verified_no_change: '已核验无新增变化' }[value] || translateJobText(String(value));
  }
  if (field === 'coverageStatus' || field === 'coverage_status') {
    return {
      released: '已正式发布', preview_only: '仅预览（未发布）', shadow_only: '仅影子结果',
      verified: '已核验', gaps_pending: '仍有缺口', verified_no_change: '已核验无新增变化',
      market_closed: '未开市或已休市', complete: '数据完整', incomplete: '数据不完整',
      verified_no_member: '已核验无符合标的', targeted_scoped: '按目标范围覆盖',
    }[value] || translateJobText(String(value));
  }
  if (field === 'stageCompletedKind' || field === 'stage_completed_kind') return JOB_VALUE_LABELS[value] || translateJobText(String(value));
  if (typeof value === 'boolean') return value ? '是' : '否';
  return JOB_VALUE_LABELS[value] || (typeof value === 'string' ? translateJobText(value) : String(value));
}
function formatJobObject(value) {
  if (!value || typeof value !== 'object') return '';
  const seen = Object.create(null);
  return Object.keys(value).reduce(function (parts, field) {
    const item = value[field];
    if (item === null || item === undefined || item === '') return parts;
    const label = jobFieldLabel(field);
    if (!label) return parts; // 未登记的内部字段只在「查看原始技术详情」中展示
    if (Array.isArray(item)) {
      const text = item.map(function (entry) { return typeof entry === 'object' ? formatJobObject(entry) : jobValueLabel(entry, field); }).filter(Boolean).join('、');
      if (text && !seen[label + '|' + text]) {
        seen[label + '|' + text] = true;
        parts.push(label + '：' + text);
      }
      return parts;
    }
    if (typeof item === 'object') {
      const nested = formatJobObject(item);
      if (nested && !seen[label + '|' + nested]) {
        seen[label + '|' + nested] = true;
        parts.push(label + '（' + nested + '）');
      }
      return parts;
    }
    const text = jobValueLabel(item, field);
    if (text && !seen[label + '|' + text]) {
      seen[label + '|' + text] = true;
      parts.push(label + '：' + text);
    }
    return parts;
  }, []).join('；');
}
function formatJobDetail(value, limit) {
  let parsed = value;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return '';
    try { parsed = JSON.parse(text); } catch (e) { parsed = text; }
  }
  const formatted = parsed && typeof parsed === 'object'
    ? (formatJobObject(parsed) || translateJobText(JSON.stringify(parsed)))
    : translateJobText(String(parsed || ''));
  const max = Number(limit) || 500;
  return formatted.length > max ? formatted.slice(0, max) + '…' : formatted;
}

// 业务执行结果逐项拆行，避免把内部 JSON 平铺成一长串「任务信息：…」；
// 未登记的技术字段不再猜测标签，统一收进「查看原始技术详情」。
function jobResultRows(value) {
  const rows = [];
  const seen = Object.create(null);
  const walk = function (obj, prefix) {
    Object.keys(obj).forEach(function (field) {
      const item = obj[field];
      if (item === null || item === undefined || item === '') return;
      const label = jobFieldLabel(field);
      // 未登记字段本身不能借父级标签进入业务列表；对象/数组继续下钻，
      // 只有其中已登记的子字段才会显示，未登记的内部值统一留在「查看原始技术详情」（F-05）。
      if (!label) {
        if (Array.isArray(item)) {
          item.forEach(function (entry) {
            if (entry && typeof entry === 'object') walk(entry, prefix);
          });
        } else if (item && typeof item === 'object') {
          walk(item, prefix);
        }
        return;
      }
      const fullLabel = prefix ? prefix + ' · ' + label : label;
      if (Array.isArray(item)) {
        if (fullLabel) {
          const text = item.map(function (entry) {
            return entry && typeof entry === 'object' ? '' : jobValueLabel(entry, field);
          }).filter(Boolean).join('、');
          if (text) {
            const key = fullLabel + '|' + text;
            if (!seen[key]) { seen[key] = true; rows.push({ label: fullLabel, text: text }); }
          }
        }
        item.forEach(function (entry) {
          if (entry && typeof entry === 'object') walk(entry, fullLabel || prefix);
        });
        return;
      }
      if (typeof item === 'object') {
        walk(item, fullLabel || prefix);
        return;
      }
      if (!fullLabel) return;
      const text = jobValueLabel(item, field);
      if (!text) return;
      const key = fullLabel + '|' + text;
      if (seen[key]) return;
      seen[key] = true;
      rows.push({ label: fullLabel, text: text });
    });
  };
  walk(value, '');
  return rows;
}

function jobResultRawText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') {
    try { return JSON.stringify(value, null, 2); } catch (e) { return ''; }
  }
  const text = String(value).trim();
  if (!text) return '';
  try { return JSON.stringify(JSON.parse(text), null, 2); } catch (e) { return text; }
}

function renderJobResultHtml(value) {
  let parsed = value;
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value); } catch (e) { parsed = { message: value }; }
  }
  const rows = parsed && typeof parsed === 'object' ? jobResultRows(parsed) : [];
  const listHtml = rows.length
    ? '<ul class="job-result-list">' + rows.map(function (row) {
      return '<li><span class="job-result-label">' + escapeHtml(row.label) + '：</span>' + escapeHtml(row.text) + '</li>';
    }).join('') + '</ul>'
    : '<p class="job-result-empty">本次执行没有可读的业务结果。</p>';
  const raw = jobResultRawText(value);
  const details = raw
    ? '<details class="job-result-raw"><summary>查看原始技术详情</summary><pre>' + escapeHtml(raw) + '</pre></details>'
    : '';
  return listHtml + details;
}
function jobDescription(job) {
  if (!job) return '';
  if (job.indexOf('market_close:') === 0) {
    const market = job.slice('market_close:'.length);
    return '每个交易日收盘后，自动抓取' + market + '持仓的当日收盘价与市值并落库，用于计算收益与净值。';
  }
  const map = {
    bond_safety_refresh: '每日 08:30 刷新可转债安全评分快照，供转债筛选与风险面板使用。',
    convertible_bond_universe_refresh: '每日 08:00 按上一交易日同步可转债全量数据（含价格、条款、评级、正股等）；目标日数据不完整时有限回看并自动重试。',
    hk_rate: '港股交易时段按 5 分钟缓存抓取实时汇率；收盘后强制抓取一次最终值并写入所有账户。',
    index_baseline: '首次启动或新增账户时，自动补齐净值起点之前的沪深300/上证/中证500/恒生等指数基准点位。',
    index_recent: '每日补齐最近交易日的指数点位，确保收益对比图数据连续。',
    nav_snapshot: '收盘后根据当日收盘价自动计算并补齐每个账户的总资产与历史净值记录。',
    stock_analysis_refresh: '每日 08:20 刷新 A 股关注个股深度分析；18:40 由单一选股轻量归档槽串行归档双市场×双策略（含影子），18:55 按港交所日历刷新港股个股分析。',
    ipo_calendar_refresh: '工作日 18:05 自动更新 IPO/打新日历与每日打新日报数据，19:45 再刷新一次。',
    ipo_history_sync: '每日 18:00 起增量同步新股历史、发行详情与首日表现；16:30/19:30/19:35 分别检查预测缺口与补齐资料。',
    market_volatility_sync: '每日 18:45 同步中债收益率、沪深指数估值、恒指市盈率等数据，并计算股市波动指标。',
    convertible_bond_valuation_refresh: '在可转债行情同步后自动刷新估值、预警与模型结果。',
    hk_trade_rules_sync: '每日同步港股证券的每手股数和交易规则，供港股持仓测算使用。',
    arbitrage_sync: '每日同步港交所和巨潮资讯的套利公告，并更新事件状态。',
    arbitrage_reparse: '按指定事件重新解析已入库公告，补齐套利条款和风险字段。',
    holiday_sync: '每月自动核对交易所法定休市日，确保「是否交易日」判断准确。',
    site_analytics_retention: '每天凌晨清理超过保留期限的网站匿名统计和运行采样。',
    storage_retention: '每天凌晨分批清理超期未引用的原始报文与过期未发布的日/周选股试算记录。',
    notification_dispatch: '按后台确认的通知批次向站内收件人投递，只处理未完成项。',
    account_price_backfill: '导入账户后补齐该日缺失的持仓基准与行情；一批最多处理 80 只，剩余自动续跑到补齐为止。',
    cn_stock_eod_sync: '交易日次日凌晨 01:00 串行执行 A 股日终行情/估值/复权/停牌、公司财务增量、指数补齐与股市波动指标，成功后同步市净率月度汇总；子阶段失败只记录失败数据集，不阻断其余子阶段。',
    hk_stock_eod_sync: '交易日次日凌晨 01:15 按港交所日历串行执行港股交易日历、每手股数与港股财务/日线/估值缺口补齐，成功后同步港股市净率月度汇总；港股开市而 A 股休市仍需运行。',
    convertible_bond_eod_sync: '交易日次日凌晨 01:30 检查可转债主档与日线分区，缺失时才复用共享采集，随后补下修动机持有人与质押输入，不重复联网。',
    exchange_announcements_sync: '交易日次日凌晨 01:45 按固定顺序采集并分发可转债公告、IPO 历史与套利公告；现金分红失败不得阻断换股结算，各子阶段失败隔离。',
    bond_analytics_refresh: '交易日次日凌晨 02:30 先刷新可转债估值快照、再计算安全评分；安全评分失败不回滚已发布的估值分区，超时窗口 360 分钟。',
    stock_analytics_refresh: '交易日次日凌晨 02:30 刷新 A 股个股分析、按港交所日历刷新港股个股分析并串行完成选股 ≤30 席轻量归档；A股/港股与选股互不回滚，超时窗口 60 分钟。',
    system_retention: '每天 04:00 清理超期网站统计与存储原始报文，并执行每周市净率月度汇总抽样对账；不访问任何外部接口。',
    manual_backfill: '手动触发：查询每个账户已落库日期范围内缺失的交易日，再重新抓取补齐。',
    manual_holiday_sync: '手动触发：立即从交易所日历重新拉取并校正当年休市日。'
  };
  return map[job] || '系统自动后台任务。';
}
function jobStatusTag(status) {
  if (status === 'done') return '<span class="tag tag-ok">成功</span>';
  if (status === 'failed') return '<span class="tag tag-over">失败</span>';
  if (status === 'running') return '<span class="tag tag-a">运行中</span>';
  return '<span class="tag">' + escapeHtml(jobStatusLabel(status)) + '</span>';
}
function fmtTime(t) {
  if (!t) return '—';
  const date = new Date(t);
  if (Number.isNaN(date.getTime())) return String(t).replace('T', ' ').slice(0, 19);
  return date.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
}

function renderJobsLegacy() {
  const el = document.getElementById('view-jobs');
  if (!el) return;
  el.innerHTML =
    '<div class="job-help">' +
      '<div class="job-help-title">📋 任务说明</div>' +
      '<div class="job-help-sub">以下自动任务由系统按周期执行；手动任务可随时点击触发，用于补救或立即生效。</div>' +
      '<div class="job-help-group"><b>自动任务</b>' +
        '<div class="job-help-item"><span class="job-help-name">A 股 / 可转债 / LOF·ETF 收盘数据（15:30）</span><span>每个交易日收盘后读取持仓的同日腾讯报价，报价时间晚于收市即用于收盘估值。</span></div>' +
        '<div class="job-help-item"><span class="job-help-name">港股收盘数据（16:30）</span><span>抓取港股持仓收盘价；随后由净值快照和港币汇率收盘任务使用当天最终数据。</span></div>' +
        '<div class="job-help-item"><span class="job-help-name">净值快照</span><span>根据已落库的收盘价，补齐每个账户的总资产和净值记录。</span></div>' +
        '<div class="job-help-item"><span class="job-help-name">指数基线与每日补齐</span><span>启动时补齐净值起点以来的指数基线；每个交易日收盘后补齐沪深300、上证、中证500、恒生等最新点位。</span></div>' +
        '<div class="job-help-item"><span class="job-help-name">港币汇率</span><span>港股交易时段实时刷新，收盘后再抓一次最终汇率，用于港股持仓人民币估值。</span></div>' +
        '<div class="job-help-item"><span class="job-help-name">可转债安全评分（08:30）</span><span>每日刷新可转债安全评分快照，供转债筛选与风险面板使用。</span></div>' +
        '<div class="job-help-item"><span class="job-help-name">可转债行情、估值与预警（08:00 / 08:15）</span><span>08:00 按上一交易日同步可转债行情、条款、评级与正股信息，随后刷新估值和预警结果；目标日数据不完整时有限回看并自动重试。</span></div>' +
        '<div class="job-help-item"><span class="job-help-name">打新日历与日报（工作日 18:05 / 19:45）</span><span>自动生成并更新 IPO/打新日历和每日打新日报。</span></div>' +
        '<div class="job-help-item"><span class="job-help-name">股市波动指标（18:45）</span><span>同步中债收益率、沪深指数估值、恒指市盈率等数据，并重新计算股市波动指标。</span></div>' +
        '<div class="job-help-item"><span class="job-help-name">个股分析与选股轻量归档（08:20 / 18:40 / 18:55）</span><span>08:20 刷新 A 股关注个股深度分析；18:40 单一槽串行归档双市场×双策略（仅落入选组合与轻量化摘要），18:55 按港交所日历刷新港股个股分析。</span></div>' +
        '<div class="job-help-item"><span class="job-help-name">休市日历同步（启动时及每月）</span><span>从交易所日历校正当年法定休市日，确保「交易日判断」准确。</span></div>' +
      '</div>' +
      '<div class="job-help-group"><b>手动任务（下方按钮）</b>' +
        '<div class="job-help-item"><span class="job-help-name">手动补漏收盘数据</span><span>先查询每个账户已落库日期范围内缺失的交易日，再逐日从行情源抓取并补写（已存在的数据不会被覆盖）。<i>适用：收盘任务因网络抖动/接口超时漏抓，导致某天收益图断点。</i></span></div>' +
      '</div>' +
    '</div>' +
    '<div class="filter-bar">' +
      '<button class="btn btn-primary btn-sm" id="job-btn-backfill" data-act="runJobBackfill">手动补漏收盘数据</button>' +
      '<button class="btn btn-outline btn-sm" data-act="loadJobsData">刷新</button>' +
    '</div>' +
     '<div id="jobs-summary" class="u-mb-14"></div>' +
    '<div class="acct-section-title">最近执行记录</div>' +
    '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table">' +
      '<thead><tr><th>任务</th><th>说明</th><th>状态</th><th>开始时间</th><th>结束时间</th><th>详情</th></tr></thead>' +
      '<tbody id="jobs-tbody"><tr><td colspan="6" class="biz-table-state-cell">加载中...</td></tr></tbody>' +
    '</table></div>';
  loadJobsData();
}

function importFederalFunds() {
  const input = document.getElementById('set-fed-file'), file = input && input.files && input.files[0];
  const button = document.getElementById('set-btn-fed');
  const form = file ? new FormData() : null;
  if (form) { form.append('file', file); if (button) button.disabled = true; }
  return window.adminImportFederalFunds(form);
}
function adminFinishFederalFunds(success) {
  const input = document.getElementById('set-fed-file'), button = document.getElementById('set-btn-fed');
  if (success && input) input.value = '';
  if (button) button.disabled = false;
}

function adminPaintJobsLegacy(d) {
  const tbody = document.getElementById('jobs-tbody'), summary = document.getElementById('jobs-summary');
  if (!tbody) return;
    // 各任务最近状态卡片
    if (summary) {
      summary.innerHTML = (d.summary && d.summary.length)
        ? '<div class="stats">' + d.summary.map(function (s) {
            const desc = escapeHtml(jobDescription(s.job));
            return '<div class="stat-card" title="' + desc + '"><div class="stat-top"><div>' +
              '<div class="label">' + escapeHtml(jobLabel(s.job)) + '</div>' +
              '<div class="u-mt-6">' + jobStatusTag(s.status) + '</div></div></div>' +
              '<div class="sub">最近：' + fmtTime(s.finished_at || s.started_at) + '</div></div>';
          }).join('') + '</div>'
        : '<div class="admin-placeholder u-pad-16" >暂无任务记录</div>';
    }
    // 执行记录表
    if (!d.recent || !d.recent.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="biz-table-state-cell">暂无执行记录</td></tr>';
    } else {
      const slotDoneSet = new Set();
      d.recent.forEach(function (j) {
        if (j.slot_id && (j.status === 'done' || j.status === 'succeeded')) slotDoneSet.add(String(j.slot_id));
      });
      tbody.innerHTML = d.recent.map(function (j) {
        const displayStatus = (j.status === 'waiting_lock' && j.slot_id && slotDoneSet.has(String(j.slot_id)))
          ? 'waiting_lock'
          : ((j.status === 'done' || j.status === 'succeeded') && Number(j.attempt_no) > 1 ? 'auto_retry_succeeded' : j.status);
        const batchHint = j.slot_id ? ' · 批次#' + Number(j.slot_id) + (j.attempt_no ? '（第' + Number(j.attempt_no) + '次）' : '') : '';
        return '<tr>' +
          '<td>' + escapeHtml(jobLabel(j.job)) + (batchHint ? '<small class="muted-cell" data-style="display:block">' + escapeHtml(batchHint) + '</small>' : '') + '</td>' +
          '<td class="biz-table-note-cell biz-table-note-cell--260">' + escapeHtml(jobDescription(j.job)) + '</td>' +
          '<td>' + jobStatusTag(displayStatus) + '</td>' +
          '<td>' + fmtTime(j.started_at) + '</td>' +
          '<td>' + fmtTime(j.finished_at) + '</td>' +
          '<td class="biz-table-note-cell biz-table-note-cell--260 biz-table-break-all">' + escapeHtml(jobDisplayText(j.detail || '', 500)) + '</td>' +
        '</tr>';
      }).join('');
    }
}
function adminPaintJobsLegacyError(network) {
  const tbody = document.getElementById('jobs-tbody'); if (!tbody) return;
  tbody.innerHTML = '<tr><td colspan="6" class="biz-table-state-cell biz-table-error">' + (network ? '网络错误，请重试' : '加载失败') + '</td></tr>';
}

function jobSlotStatusTag(status, late, waiting) {
  if (status === 'waiting_readiness') return '<span class="tag tag-a">等待复查</span>';
  if (status === 'waiting_lock') return '<span class="tag tag-a">等待共享行情</span>';
  if (status === 'waiting_retry') return '<span class="tag tag-a">等待自动重试</span>';
  if (status === 'auto_retry_succeeded') return '<span class="tag tag-ok">已自动重试成功</span>';
  if (waiting && status === 'pending') return '<span class="tag tag-a">等待复查</span>';
  if (late && status === 'pending') return '<span class="tag tag-over">超时待处理</span>';
  if (status === 'succeeded' || status === 'done') return '<span class="tag tag-ok">成功</span>';
  if (status === 'running') return '<span class="tag tag-a">运行中</span>';
  if (status === 'failed' || status === 'blocked') return '<span class="tag tag-over">' + (status === 'blocked' ? '已阻塞' : '失败') + '</span>';
  if (status === 'degraded') return '<span class="tag tag-warn">降级</span>';
  return '<span class="tag">待运行</span>';
}

function renderGroupedAlertSummary(alert) {
  const items = Array.isArray(alert.group_items) ? alert.group_items : [];
  const count = Number(alert.group_count || items.length || 1);
  const slotStatus = String(alert.slot_status || '').trim();
  const statusHint = slotStatus === 'blocked'
    ? '<span class="tag tag-over">当前已阻塞</span> '
    : (slotStatus === 'succeeded' ? '<span class="tag tag-ok">原任务已成功</span> ' : '');
  const rawSummary = alert.raw_summary && alert.raw_summary !== alert.summary ? String(alert.raw_summary) : '';
  const rawFold = rawSummary
    ? '<details class="job-result-raw job-error-raw"><summary>查看技术详情</summary><pre>' + escapeHtml(rawSummary) + '</pre></details>'
    : '';
  if (count <= 1 && items.length <= 1) {
    return statusHint + escapeHtml(jobDisplayText(alert.summary || alert.subject || '', 300)) + rawFold;
  }
  const detailItems = (items.length ? items : [alert]).map(function (item) {
    const scope = [item.scopeType || item.scope_type, item.businessDate || item.business_date].filter(Boolean).join(' / ');
    const text = jobDisplayText(item.summary || item.subject || '', 500);
    return '<li>' + escapeHtml((scope ? scope + '：' : '') + text) + '</li>';
  }).join('');
  return '<div>' + statusHint + escapeHtml(jobDisplayText(alert.summary || alert.subject || '', 300)) +
    '</div>' + rawFold + '<details class="job-alert-group"><summary>归并 ' + count + ' 条告警，展开明细</summary><ul>' + detailItems + '</ul></details>';
}

function switchJobsTab(tab) {
  jobsActiveTab = tab || 'slots';
  document.querySelectorAll('[data-jobs-tab]').forEach(function (btn) {
    const active = btn.dataset.jobsTab === jobsActiveTab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  document.querySelectorAll('[data-jobs-panel]').forEach(function (panel) {
    panel.hidden = panel.dataset.jobsPanel !== jobsActiveTab;
  });
}

function renderJobs() {
  const el = document.getElementById('view-jobs');
  if (!el) return;
  el.innerHTML =
    '<div class="job-help">' +
      '<div class="job-help-sub">展示每日排程计划、实际执行结果与邮件告警。失败或漏跑时可直接点击补跑，所有补跑与确认操作均会记入操作日志。</div>' +
      '<details class="job-schedule-guide">' +
        '<summary>查看完整排程时段与各业务数据归属说明（周一/凌晨无任务原因）</summary>' +
        '<div class="job-schedule-guide-body">' +
          '<p><strong>波次一（每个交易日盘后 15:30–19:45）</strong>：A股/可转债/LOF·ETF 收盘数据（15:30）、港币汇率（16:15）、港股收盘数据（16:30）、净值快照（16:20/18:30）、交易所公告（17:30 打新傍晚前置、19:30 首日资料补全）、打新日历与日报（18:05/19:45）。</p>' +
          '<p><strong>波次二（交易日次日凌晨 01:00–04:00）</strong>：周五数据在<strong>周六凌晨</strong>执行，周日休市故<strong>周一凌晨不排全量日终</strong>（周一/节后首日 01:45 仅跑周末套利公告补扫）：</p>' +
          '<ul>' +
            '<li><strong>01:00 A股日终与财报指数波动同步</strong>：负责<strong>股票筛选 A股 PE/PB 估值</strong>（市盈率/市净率）、全市场日线/财报、主要指数及<strong>市场周期指标</strong>。</li>' +
            '<li><strong>01:15 港股日终与财报同步</strong>：负责<strong>股票筛选 港股当日 K 线与市净率估值</strong>、港股财报与日历规则。</li>' +
            '<li><strong>01:30 可转债主档日线与持有人同步</strong>：负责可转债主档/日线与下修持有人/质押输入。</li>' +
            '<li><strong>01:45 交易所公告统一采集与分发</strong>：负责<strong>套利公告机会识别</strong>、现金分红、换股结算、可转债公告与 IPO 历史（周一/节后首日 01:45 自动补扫周末套利公告）。</li>' +
            '<li><strong>02:30 可转债估值与安全评分刷新 / 个股分析与选股轻量归档刷新</strong>：只读库内事实刷新分析快照与选股组合。</li>' +
            '<li><strong>04:00 系统数据保留与对账清理</strong>（每日）及<strong>休市日历月度同步</strong>（每月 1 日 04:30）。</li>' +
          '</ul>' +
        '</div>' +
      '</details>' +
    '</div>' +
    '<div class="filter-bar">' +
      '<button class="btn btn-primary btn-sm" id="job-btn-backfill" data-act="runJobBackfill">手动补漏收盘数据</button>' +
      '<button class="btn btn-outline btn-sm" data-act="loadJobsData">刷新</button>' +
      '<button class="btn btn-ghost btn-sm" data-act="adminSwitchViewAct" data-arg1="ops">前往手工数据运维 →</button>' +
      '<span id="job-worker-status" class="job-worker-status">正在检查后台任务进程…</span>' +
    '</div>' +
    '<div id="jobs-summary" class="u-mb-10"></div>' +
    '<div class="admin-toolbar-row admin-jobs-tabbar">' +
      '<div class="admin-segmented admin-segmented--prominent" role="tablist" aria-label="自动任务分类视图">' +
        '<button type="button" class="admin-seg-btn active" role="tab" aria-selected="true" data-jobs-tab="slots" data-act="switchJobsTab" data-arg1="slots">今日计划与运行 <span class="admin-seg-count" id="jobs-tab-count-slots">0</span></button>' +
        '<button type="button" class="admin-seg-btn" role="tab" aria-selected="false" data-jobs-tab="alerts" data-act="switchJobsTab" data-arg1="alerts">待处理告警 <span class="admin-seg-count" id="jobs-tab-count-alerts">0</span></button>' +
        '<button type="button" class="admin-seg-btn" role="tab" aria-selected="false" data-jobs-tab="history" data-act="switchJobsTab" data-arg1="history">已恢复/已确认告警 <span class="admin-seg-count" id="jobs-tab-count-history">0</span></button>' +
        '<button type="button" class="admin-seg-btn" role="tab" aria-selected="false" data-jobs-tab="runs" data-act="switchJobsTab" data-arg1="runs">最近运行记录 <span class="admin-seg-count" id="jobs-tab-count-runs">0</span></button>' +
      '</div>' +
    '</div>' +
    '<div class="admin-job-panel" data-jobs-panel="slots">' +
      '<div id="jobs-slots-filters"></div>' +
      '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table"><thead><tr><th>任务</th><th>计划时间</th><th>状态</th><th>尝试次数</th><th>数据日期</th><th>最近结果</th><th>操作</th></tr></thead>' +
        '<tbody id="jobs-slots-tbody"><tr><td colspan="7" class="biz-table-state-cell">加载中…</td></tr></tbody></table></div>' +
    '</div>' +
    '<div class="admin-job-panel" data-jobs-panel="alerts" hidden>' +
      '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table"><thead><tr><th>时间</th><th>任务</th><th>告警</th><th>状态</th><th>操作</th></tr></thead>' +
        '<tbody id="jobs-alerts-tbody"><tr><td colspan="5" class="biz-table-state-cell">加载中…</td></tr></tbody></table></div>' +
    '</div>' +
    '<div class="admin-job-panel" data-jobs-panel="history" hidden>' +
      '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table"><thead><tr><th>时间</th><th>任务</th><th>告警</th><th>状态</th></tr></thead>' +
        '<tbody id="jobs-alert-history-tbody"><tr><td colspan="4" class="biz-table-state-cell">加载中…</td></tr></tbody></table></div>' +
    '</div>' +
    '<div class="admin-job-panel" data-jobs-panel="runs" hidden>' +
      '<div class="admin-table-wrap biz-table-scroll"><table class="biz-table"><thead><tr><th>任务</th><th>状态</th><th>开始时间</th><th>结束时间</th><th>触发方式</th><th>详情</th></tr></thead>' +
        '<tbody id="jobs-tbody"><tr><td colspan="6" class="biz-table-state-cell">加载中…</td></tr></tbody></table></div>' +
    '</div>' +
    '<details class="job-lowfreq-tools" id="job-lowfreq-tools">' +
      '<summary>更多运维工具（低频操作）</summary>' +
      '<div class="job-lowfreq-tools-body">' +
        '<span class="sub">仅在核验管理员邮件通道连通性时使用，点击后需二次确认，避免日常巡检误触。</span>' +
        '<button type="button" class="btn btn-outline btn-sm" id="job-btn-test-alert-email" data-act="testJobAlertEmail">测试告警邮件</button>' +
      '</div>' +
    '</details>';
  switchJobsTab(jobsActiveTab);
  loadJobsData();
  if (jobsPollTimer) clearInterval(jobsPollTimer);
  jobsPollTimer = setInterval(function () {
    if (document.visibilityState === 'visible' && document.getElementById('view-jobs')?.classList.contains('active')) loadJobsData();
  }, 30000);
  if (!jobsVisibilityBound) {
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && document.getElementById('view-jobs')?.classList.contains('active')) loadJobsData();
    });
    jobsVisibilityBound = true;
  }
}

function adminConfirmJobRetry(label, targetDate, source, cost) {
  return projectConfirm('确认补跑“' + label + '”？\n目标业务日期：' + targetDate + '\n访问数据源：' + source + '\n成本提示：' + cost + '。', { danger: true, title: '确认补跑' });
}

function adminConfirmTestAlertEmail() {
  return projectConfirm('确认立即向管理员告警邮箱发送一封测试告警邮件？', { title: '发送测试告警邮件', confirmText: '确认发送' });
}

function loadJobsData() {
  ensureJobMonitorControls();
  ensureJobMonitorAdvancedControls();
  return window.adminLoadJobsData(jobSlotQuery());
}
function adminPaintJobs(data) {
  const slotBody = document.getElementById('jobs-slots-tbody');
  const runBody = document.getElementById('jobs-tbody');
  const alertBody = document.getElementById('jobs-alerts-tbody');
  const alertHistoryBody = document.getElementById('jobs-alert-history-tbody');
  const summary = document.getElementById('jobs-summary');
    const overview = data[0], slots = data[1].list || [], runs = data[2], alerts = data[3].list || [], alertHistory = data[4].list || [];
    if (summary) {
      const counts = (overview.counts || []).reduce((map, item) => { map[item.status] = item.count; return map; }, {});
      const alertCounts = (overview.alerts || []).reduce((map, item) => { map[item.status] = Number(item.count || 0); return map; }, {});
      const emailConfigured = Boolean(overview.health && overview.health.emailConfigured);
      const emailStatus = !emailConfigured ? '未配置' : (alertCounts.send_failed ? '投递失败' : '正常');
      const emailColor = !emailConfigured || alertCounts.send_failed ? '#d93025' : '#188038';
      // 告警组数取总览的归并组计数合计，不用告警列表长度：列表最多 30 组，
      // 超过就少算，且运营分析按同一归并口径统计，两处必须同快照对得上。
      const alertGroupTotal = Object.keys(alertCounts)
        .reduce(function (sum, key) { return sum + Number(alertCounts[key] || 0); }, 0);
      summary.innerHTML = '<div class="stats">' +
        '<div class="stat-card"><div class="label">今日计划</div><div class="value">' + slots.length + '</div><div class="sub">今日排定自动任务</div></div>' +
        '<div class="stat-card"><div class="label">已成功</div><div class="value u-c-good" >' + (counts.succeeded || 0) + '</div><div class="sub">可继续观察数据日期</div></div>' +
        '<div class="stat-card"><div class="label">待处理异常</div><div class="value u-c-danger" >' + ((counts.failed || 0) + (counts.blocked || 0) + (counts.degraded || 0)) + '</div><div class="sub">失败、阻塞或降级</div></div>' +
        '<div class="stat-card"><div class="label">告警组数</div><div class="value">' + alertGroupTotal + '</div><div class="sub">待处理告警按根因归并</div></div>' +
        '<div class="stat-card"><div class="label">邮件告警</div><div class="value" data-style="color:' + emailColor + '">' + emailStatus + '</div><div class="sub">异常自动触发邮件通知</div></div>' +
      '</div>';
    }
    const workerText = formatWorkerHealthText(overview.workers || []);
    const workerEl = document.getElementById('job-worker-status'); if (workerEl) workerEl.textContent = workerText;
    adminSyncTopbarWorkerStatus(overview);
    const statusFilterVal = (document.getElementById('job-status-filter') || {}).value || '';
    const visibleSlots = statusFilterVal === 'abnormal'
      ? slots.filter(function (s) { return s.status === 'failed' || s.status === 'blocked' || s.status === 'degraded'; })
      : slots;
    const setTabCount = function (id, val, danger) {
      const cEl = document.getElementById(id);
      if (!cEl) return;
      cEl.textContent = String(val);
      cEl.classList.toggle('admin-seg-count--danger', Boolean(danger && val > 0));
    };
    setTabCount('jobs-tab-count-slots', visibleSlots.length, statusFilterVal === 'abnormal');
    setTabCount('jobs-tab-count-alerts', alerts.length, true);
    setTabCount('jobs-tab-count-history', alertHistory.length, false);
    setTabCount('jobs-tab-count-runs', (runs.recent && runs.recent.length) || 0, false);
    if (slotBody) slotBody.innerHTML = visibleSlots.length ? visibleSlots.map(renderJobSlotRow).join('') : '<tr><td colspan="7" class="biz-table-state-cell">暂无计划</td></tr>';
    const freshness = document.getElementById('jobs-freshness');
    if (freshness) freshness.innerHTML = '<div class="job-help-sub">数据日期：' + escapeHtml(slots.filter(function (slot) { return slot.data_as_of; }).map(function (slot) { return formatSlotDisplayName(slot) + ' ' + String(slot.data_as_of).slice(0, 10); }).join(' ｜ ') || '暂无可确认数据日期') + '</div>';
    if (runBody) {
      if (runs.recent && runs.recent.length) {
        const slotDoneSet = new Set();
        runs.recent.forEach(function (j) {
          if (j.slot_id && (j.status === 'done' || j.status === 'succeeded')) slotDoneSet.add(String(j.slot_id));
        });
        runBody.innerHTML = runs.recent.map(function (j) {
          const collapsedNote = Number(j.collapsed_count) > 1
            ? ' <span class="job-collapsed-tag">（' + escapeHtml(j.collapsed_date || '') + ' 合并 ' + Number(j.collapsed_count) + ' 次）</span>'
            : '';
          const slotKey = j.slot_id ? String(j.slot_id) : '';
          const resolvedLater = j.status === 'waiting_lock' && slotKey && slotDoneSet.has(slotKey);
          const displayStatus = ((j.status === 'done' || j.status === 'succeeded') && Number(j.attempt_no) > 1)
            ? 'auto_retry_succeeded'
            : j.status;
          const batchHint = j.slot_id
            ? '<small class="muted-cell" data-style="display:block">批次#' + Number(j.slot_id) + (j.attempt_no ? '（第' + Number(j.attempt_no) + '次）' : '') + (resolvedLater ? ' · 同批已重试成功' : '') + '</small>'
            : '';
          return '<tr><td>' + escapeHtml(jobLabel(j.job)) + collapsedNote + batchHint + '</td><td>' + jobStatusTag(displayStatus) + '</td><td>' + fmtTime(j.started_at) + '</td><td>' + fmtTime(j.finished_at) + '</td><td>' + escapeHtml(jobTriggerLabel(j.trigger_type || 'scheduled')) + '</td><td class="biz-table-note-cell biz-table-note-cell--300 biz-table-break-all">' + escapeHtml(jobDisplayText(j.detail || '', 500)) + '</td></tr>';
        }).join('');
      } else {
        runBody.innerHTML = '<tr><td colspan="6" class="biz-table-state-cell">暂无运行记录</td></tr>';
      }
    }
    if (alertBody) alertBody.innerHTML = alerts.length ? alerts.map(function (alert) {
       return '<tr><td>' + fmtTime(alert.last_seen_at) + '</td><td>' + escapeHtml(jobLabel(alert.job_code)) + '</td><td class="biz-table-note-cell biz-table-note-cell--320 biz-table-break-word">' + renderGroupedAlertSummary(alert) + '</td><td>' + escapeHtml(jobStatusLabel(alert.status)) + '</td><td><button class="btn btn-outline btn-xs" data-act="resendJobAlert" data-arg1="' + Number(alert.alert_id) + '">重发</button> <button class="btn btn-outline btn-xs" data-act="acknowledgeJobAlert" data-arg1="' + Number(alert.alert_id) + '">确认</button></td></tr>';
    }).join('') : '<tr><td colspan="5" class="biz-table-state-cell">暂无待处理告警</td></tr>';
    if (alertHistoryBody) alertHistoryBody.innerHTML = alertHistory.length ? alertHistory.map(function (alert) {
       return '<tr><td>' + fmtTime(alert.last_seen_at) + '</td><td>' + escapeHtml(jobLabel(alert.job_code)) + '</td><td class="biz-table-note-cell biz-table-note-cell--320 biz-table-break-word">' + renderGroupedAlertSummary(alert) + '</td><td>' + escapeHtml(jobStatusLabel(alert.status)) + '</td></tr>';
    }).join('') : '<tr><td colspan="4" class="biz-table-state-cell">暂无历史告警</td></tr>';
}
function adminPaintJobsError() {
  const slotBody = document.getElementById('jobs-slots-tbody');
  const runBody = document.getElementById('jobs-tbody');
  const alertBody = document.getElementById('jobs-alerts-tbody');
  const alertHistoryBody = document.getElementById('jobs-alert-history-tbody');
  const summary = document.getElementById('jobs-summary');

    if (slotBody) slotBody.innerHTML = '<tr><td colspan="7" class="biz-table-state-cell biz-table-error">加载失败，请刷新重试</td></tr>';
    if (runBody) runBody.innerHTML = '<tr><td colspan="6" class="biz-table-state-cell biz-table-error">加载失败，请刷新重试</td></tr>';
    if (alertBody) alertBody.innerHTML = '<tr><td colspan="5" class="biz-table-state-cell biz-table-error">加载失败，请刷新重试</td></tr>';
    if (alertHistoryBody) alertHistoryBody.innerHTML = '<tr><td colspan="4" class="biz-table-state-cell biz-table-error">加载失败，请刷新重试</td></tr>';
}

function ensureJobMonitorControls() {
  const host = document.getElementById('jobs-slots-filters') || document.getElementById('jobs-summary');
  if (!host) return;
  if (!document.getElementById('job-status-filter')) {
    const barHtml =
      '<div class="filter-bar">' +
        '<label>日期 <input id="job-date-filter" type="date" data-act="loadJobsData"></label>' +
        '<label>任务状态 <select id="job-status-filter" data-act="loadJobsData">' +
          '<option value="">全部</option><option value="abnormal">待处理异常</option><option value="pending">待执行</option><option value="running">运行中</option>' +
          '<option value="failed">失败</option><option value="blocked">阻塞</option><option value="degraded">降级</option>' +
          '<option value="succeeded">成功</option></select></label>' +
        '<label>分类 <select id="job-category-filter" data-act="loadJobsData"><option value="">全部分类</option><option value="data_sync">数据同步</option><option value="system">系统任务</option></select></label>' +
        '<label>触发方式 <select id="job-trigger-filter" data-act="loadJobsData"><option value="">全部触发</option><option value="scheduled">定时</option><option value="manual_retry">人工补跑</option><option value="auto_retry">自动重试</option></select></label>' +
        '<label>关键词 <input id="job-keyword-filter" type="search" placeholder="任务或错误内容"></label>' +
      '</div>' +
      '<div id="jobs-freshness" class="u-mb-10"></div>';
    if (host.id === 'jobs-slots-filters') host.innerHTML = barHtml;
    else host.insertAdjacentHTML('afterend', barHtml);
    const kw = document.getElementById('job-keyword-filter');
    if (kw) kw.addEventListener('keydown', function (event) { if (event.key === 'Enter') loadJobsData(); });
  }
  if (jobsPendingSlotStatusFilter !== null) {
    const stEl = document.getElementById('job-status-filter');
    if (stEl) stEl.value = jobsPendingSlotStatusFilter;
    ['job-date-filter', 'job-category-filter', 'job-trigger-filter', 'job-keyword-filter'].forEach(function (id) {
      const el = document.getElementById(id);
      if (el) el.value = '';
    });
    jobsPendingSlotStatusFilter = null;
  }
}

function jobSlotQuery() {
  const fields = [
    ['date', 'job-date-filter'], ['status', 'job-status-filter'],
    ['category', 'job-category-filter'], ['trigger', 'job-trigger-filter'],
    ['keyword', 'job-keyword-filter'],
  ];
  return fields.reduce(function (query, item) {
    const el = document.getElementById(item[1]);
    const value = el && el.value ? String(el.value).trim() : '';
    if (!value || (item[0] === 'status' && value === 'abnormal')) return query;
    return query + '&' + item[0] + '=' + encodeURIComponent(value);
  }, '');
}

function jobDisplayText(value, limit) {
  const text = formatJobDetail(value, limit).replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim();
  if (/(Permission denied|权限不足)/i.test(text) && /ipo_xgb_model\.json/i.test(text)) {
    return 'XGBoost 模型文件写入失败：ipo_xgb_model.json 权限不足，请重新部署修复目录归属。';
  }
  if ((text.match(/\uFFFD/g) || []).length >= 3) {
    return '历史运行输出编码异常，原内容无法完整还原；重新执行后将以 UTF-8 正常显示。';
  }
  const max = Number(limit) || 300;
  return text.length > max ? text.slice(0, max) + '…' : text;
}

function ensureJobMonitorAdvancedControls() {
  // 筛选栏已在 ensureJobMonitorControls 合并为单行工具条，此处仅保持表头契约
  const table = document.getElementById('jobs-slots-tbody')?.closest('table');
  if (table) {
    const headers = table.querySelectorAll('thead th');
    ['任务', '计划时间', '状态', '尝试次数', '数据日期', '最近结果', '操作'].forEach(function (text, index) {
      if (headers[index]) headers[index].textContent = text;
    });
  }
}

function renderJobSlotRow(slot) {
  const detail = '<button class="btn btn-outline btn-xs" data-act="openJobSlotDetail" data-arg1="' + Number(slot.slot_id) + '">详情</button>';
  const validate = (slot.status === 'succeeded' || slot.status === 'degraded')
    ? ' <button class="btn btn-outline btn-xs" data-act="validateJobSlotFromUi" data-arg1="' + Number(slot.slot_id) + '">重新校验</button>' : '';
  const retry = (slot.status === 'failed' || slot.status === 'degraded' || slot.status === 'blocked')
    ? ' <button class="btn btn-outline btn-xs" data-act="retryJobSlotFromUi" data-arg1="' + Number(slot.slot_id) + '">立即补跑</button> <button class="btn btn-outline btn-xs" data-act="acknowledgeJobSlot" data-arg1="' + Number(slot.slot_id) + '">确认</button>' : '';
  const watermark = slot.data_as_of ? String(slot.data_as_of).slice(0, 10) : '-';
  // 正常等待（官方待披露/字段复查冷却/续批）必须显式说明复查时间和剩余项，
  // 不能只用“待运行”表示，也不能把它标成超时待处理。
  const waitingState = slot.waiting_state && slot.waiting_state.waiting ? slot.waiting_state : null;
  const waitingNote = waitingState && waitingState.label ? waitingState.label + '；' : '';
  const collapsedNote = Number(slot.collapsed_count) > 1
    ? '当日合并 ' + Number(slot.collapsed_count) + ' 次计划（成功 ' + Number(slot.collapsed_succeeded || 0) + '，待执行 ' + Number(slot.collapsed_pending || 0) + '）；'
    : '';
  const resultText = collapsedNote + waitingNote + (slot.last_error || (slot.result_summary ? formatJobDetail(slot.result_summary, 300) : ''));
  const titleBadge = Number(slot.collapsed_count) > 1
    ? ' <span class="job-collapsed-tag">（合并 ' + Number(slot.collapsed_count) + ' 条）</span>'
    : '';
  return '<tr><td>' + escapeHtml(formatSlotDisplayName(slot)) + titleBadge + '</td><td>' + fmtTime(slot.scheduled_for) + '</td><td>' + jobSlotStatusTag(slot.status, slot.is_late, Boolean(waitingState)) + '</td><td>' + Number(slot.attempt_count || 0) + '/' + Number(slot.max_attempts || 4) + '</td><td>' + escapeHtml(watermark) + '</td><td class="biz-table-note-cell biz-table-note-cell--260 biz-table-break-word">' + escapeHtml(jobDisplayText(resultText, 300)) + '</td><td>' + detail + validate + retry + '</td></tr>';
}


function adminPaintJobSlotDetailLegacy(d) {
    openAdminModal('任务详情', '<div class="job-detail"><p><b>任务：</b>' + escapeHtml(formatSlotDisplayName(d)) + '</p><p><b>状态：</b>' + jobSlotStatusTag(d.status) + '</p><p><b>计划时间：</b>' + fmtTime(d.scheduled_for) + '</p><p><b>最近错误：</b>' + escapeHtml(jobDisplayText(d.last_error || '无', 1000)) + '</p><p><b>结果：</b><br>' + escapeHtml(jobDisplayText(d.result_summary || {}, 4000)) + '</p></div>', '<button class="btn btn-outline" data-act="closeAdminModal">关闭</button>');
}

// 任务详情包含执行尝试、数据水位、依赖、邮件告警和人工审计，便于直接定位异常。
function adminPaintJobSlotDetail(d) {
    const list = function (items, mapper, empty) {
      return (items || []).map(mapper).join('') || '<li>' + empty + '</li>';
    };
    const runs = list(d.runs, function (run) {
      const rawRun = [
        run.error_type ? 'error_type: ' + run.error_type : '',
        run.detail ? 'detail: ' + (typeof run.detail === 'object' ? jobResultRawText(run.detail) : run.detail) : '',
      ].filter(Boolean).join('\n');
      const translatedRun = jobDisplayText(run.detail || '', 1000);
      const runRaw = rawRun
        ? '<details class="job-result-raw job-error-raw"><summary>查看原始技术详情</summary><pre>' + escapeHtml(rawRun) + '</pre></details>'
        : '';
      return '<li>' + escapeHtml(jobStatusLabel(run.status)) + ' / ' + fmtTime(run.started_at) + ' / ' + escapeHtml(jobTriggerLabel(run.trigger_type)) + ' / 外部请求 ' + Number(run.external_call_count || 0) + ' 次 / ' + escapeHtml(jobErrorTypeLabel(run.error_type) || '-') + ' / ' + escapeHtml(translatedRun || '-') + runRaw + '</li>';
    }, '暂无执行记录');
    const deps = list(d.dependencies, function (dep) { return '<li>' + escapeHtml(jobLabel(dep.job_code)) + '：' + escapeHtml(jobStatusLabel(dep.status)) + '，数据日期 ' + escapeHtml(dep.data_as_of ? String(dep.data_as_of).slice(0, 10) : '-') + '</li>'; }, '无前置依赖');
    const alerts = list(d.alerts, function (alert) { return '<li>' + escapeHtml(jobStatusLabel(alert.status)) + ' / 尝试 ' + Number(alert.send_attempts || 0) + ' / ' + (alert.last_send_error ? jobErrorHtml(alert.last_send_error, 1000) : escapeHtml(alert.subject || '')) + '</li>'; }, '无告警记录');
    const audits = list(d.audits, function (audit) { return '<li>' + escapeHtml(audit.actor || '-') + ' / ' + escapeHtml(jobActionLabel(audit.action)) + ' / ' + escapeHtml(audit.created_at || '') + '</li>'; }, '无审计记录');
    const freshness = d.freshness_validation || {};
    const summary = d.result_summary || {};
    const pendingStages = (summary.pendingStages || [])
      .map(function (code) { return jobValueLabel(code, 'pendingStages'); })
      .filter(Boolean);
    const callLimit = Number(summary.slotExternalCallsLimit || 0);
    const callTotal = Number(summary.slotExternalCallsTotal || 0);
    const callSummaryText = callLimit > 0
      ? ('外部接口请求 ' + callTotal + '/' + callLimit + ' 次')
      : ('外部接口请求 ' + callTotal + ' 次（未设固定上限）');
    const continuation = '目标日期 ' + (summary.targetDate || summary.target_trade_date || d.business_date || '-') +
      '；续批 ' + (summary.continuationRequired ? '是' : '否') +
      '（第' + Number(summary.continuationCount || 0) + '批/上限' + Number(summary.continuationMaxBatches || 0) + '）' +
      '；剩余 ' + (summary.lastRemaining ?? summary.remaining ?? '-') +
      '；无进展 ' + Number(summary.noProgressCount || 0) +
      '；' + callSummaryText +
      '；待完成步骤 ' + (pendingStages.join('、') || '无');
    const waitingState = d.waiting_state && d.waiting_state.waiting ? d.waiting_state : null;
    const waitingReason = waitingState && waitingState.waitReason
      ? jobValueLabel(waitingState.waitReason, 'waitReason') : '';
    const waitingText = waitingState
      ? (translateJobText(waitingState.label || '等待中') + (waitingReason ? '（原因：' + waitingReason + '）' : ''))
      : '当前不需要等待复查';
    const purpose = jobPurpose(d.job_code || d.job);
    const purposeHtml = purpose
      ? '<p><b>用途：</b>服务「' + escapeHtml(purpose[0]) + '」——' + escapeHtml(purpose[1]) + '</p>'
      : '<p><b>用途：</b>该任务暂未登记用途说明，可在下方原始技术详情中核对</p>';
    const html = '<div class="job-detail"><p><b>任务：</b>' + escapeHtml(formatSlotDisplayName(d)) + '</p>' + purposeHtml + '<p><b>计划时间：</b>' + fmtTime(d.scheduled_for) + '</p><p><b>业务执行结果：</b></p>' + renderJobResultHtml(d.business_execution || d.result_summary || {}) + '<p><b>续批与止损：</b>' + escapeHtml(continuation) + '</p><p><b>等待复查：</b>' + escapeHtml(waitingText) + '</p><p><b>数据新鲜度校验：</b>' + escapeHtml(freshness.status === 'passed' ? '通过' : freshness.status === 'not_required' ? '无需核对数据日期' : freshness.status === 'degraded' ? '未达到目标日期' : '待校验') + '；数据日期 ' + escapeHtml(freshness.dataAsOf ? String(freshness.dataAsOf).slice(0, 10) : '-') + '；业务日期 ' + escapeHtml(freshness.businessDate || '-') + '</p><p><b>计划状态：</b>' + jobSlotStatusTag(d.status, false, Boolean(waitingState)) + '</p><div class="job-detail-row"><b>最近错误：</b>' + jobErrorHtml(d.last_error || '', 1000) + '</div><p><b>执行尝试：</b></p><ul>' + runs + '</ul><p><b>依赖：</b></p><ul>' + deps + '</ul><p><b>邮件告警：</b></p><ul>' + alerts + '</ul><p><b>人工审计：</b></p><ul>' + audits + '</ul></div>';
    openAdminModal('任务详情', html, '<button class="btn btn-outline" data-act="closeAdminModal">关闭</button>');
}

function adminSetManualJobBusy(id, busy) {
  const button = document.getElementById(id); if (!button) return;
  button.disabled = !!busy;
  button.textContent = busy ? (id === 'job-btn-backfill' ? '补漏中...' : '核对中...')
    : (id === 'job-btn-backfill' ? '手动补漏收盘数据' : '从交易所核对本年休市日');
}

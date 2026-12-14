const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { nextIpoHistorySyncDelay, nextIpoHistorySchedule, pythonCandidates, SCRIPT } = require('../jobs/ipoHistorySync');

function instant(text) { return new Date(text); }

// 2026-08-11 19:00 上海时间 -> 当日 19:30 第二轮核心事实，30 分钟后。
assert.strictEqual(nextIpoHistorySyncDelay(instant('2026-08-11T11:00:00Z')), 30 * 60 * 1000);
assert.strictEqual(nextIpoHistorySchedule(instant('2026-08-11T11:00:00Z')).mode, 'core');
assert.strictEqual(nextIpoHistorySchedule(instant('2026-08-11T11:00:00Z')).hour, 19);
assert.strictEqual(nextIpoHistorySchedule(instant('2026-08-11T11:32:00Z')).mode, 'enrichment');
assert.strictEqual(nextIpoHistorySyncDelay(instant('2026-08-11T11:32:00Z')), 3 * 60 * 1000);
// 2026-08-11 16:31 上海时间 -> 16:30 任务已错过，下一轮为 18:00 核心事实。
assert.strictEqual(nextIpoHistorySchedule(instant('2026-08-11T08:31:00Z')).mode, 'core');
// 2026-08-11 16:01 上海时间 -> 16:30 先检查下一交易日预测资料缺口。
assert.strictEqual(nextIpoHistorySchedule(instant('2026-08-11T08:01:00Z')).mode, 'prediction_ready');
assert.strictEqual(nextIpoHistorySyncDelay(instant('2026-08-11T08:01:00Z')), 29 * 60 * 1000);
// 周五 20:00 上海时间 -> 下周一 16:30 上市前预测缺口检查。
assert.strictEqual(nextIpoHistorySyncDelay(instant('2026-08-14T12:00:00Z')), (68 * 60 + 30) * 60 * 1000);
assert.strictEqual(nextIpoHistorySchedule(instant('2026-08-14T12:00:00Z')).mode, 'prediction_ready');
assert.ok(fs.existsSync(SCRIPT), '独立新股历史同步脚本不存在');
assert.ok(pythonCandidates().length > 0, '没有 Python 候选解释器');

const source = fs.readFileSync(SCRIPT, 'utf8');
assert.match(source, /timedelta\(days=60\)/, '缺少 60 天重叠窗口');
assert.match(source, /返回空结果，已拒绝推进水位/, '空接口未阻止同步成功');
assert.match(source, /COALESCE\(EXCLUDED\.issue_price,old\.issue_price\)/, '空发行价可能覆盖旧值');
assert.doesNotMatch(source, /first_day_retry_count,0\) < 3/, '首日涨幅补偿不应永久放弃第 4 次及后续重试');
assert.doesNotMatch(source, /cutoff = today - timedelta\(days=14\)/, '首日涨幅补偿不应只覆盖最近 14 天');
assert.match(source, /def enrich_stock_missing_details\(/, '缺失详情没有定点补全函数');
assert.doesNotMatch(source, /limit=8/, '新股资料补全不应限制为固定 8 条');
assert.doesNotMatch(source, /ipo_date >= \(%s::date - INTERVAL '730 days'\)/, '新股资料补全不应只统计近 730 天缺口');
assert.match(source, /priority_codes=target_codes/, '晚间补全没有优先处理目标日发行记录');
assert.match(source, /remaining_by_field/, '补全结果没有按字段统计全部缺口');
assert.match(source, /source_unavailable/, '行业PE缺失没有与可重试资料缺口分离');
assert.match(source, /backfill_first_day\(cur, _now_shanghai\(\)/, '全量资料补全仍需保留首日表现回填');
assert.match(source, /mode == "prediction_ready"/, '上市前预测缺口阶段没有与首日表现回填隔离');
assert.match(source, /target_text = str\(target_date\)\[:10\] if target_date else ""/, '发行阶段目标日字符串未标准化');
assert.match(source, /ipo_date=%s OR listing_date=%s/, '晚间补全未优先处理目标日上市新股');
assert.match(source, /if values\.get\("listing_date"\) in \(None, ""\)/, '已有上市日期仍被误标为待公告');
assert.match(source, /historical_enrichment/, '详情补全未保留来源记录');
assert.match(source, /def _refresh_new_share_snapshot\(/, '晚间阶段没有重新刷新发行公告');
assert.match(source, /retry_same_day=True/, '晚间阶段没有允许同日重试发行资料');
assert.match(source, /choices=\("core", "prediction_ready", "enrichment"\)/, '缺少上市前预测缺口模式');
assert.match(source, /target_enrichment_codes\(cur, target_date\)/, '上市前预补全没有按下一交易日锁定目标新股');
assert.match(source, /fill_target_details_from_local\(cur, target_date, today\)/, '上市前阶段没有优先复用本地标准层');
assert.match(source, /market\.daily_valuations/, '行业PE没有优先读取本地估值层');
assert.match(source, /same_day_target_attempted_codes/, '晚间资料补全没有排除同日已尝试的目标新股');
assert.match(source, /pending_not_due/, '数据质量未区分尚未到期字段');
assert.match(source, /AND \(\(%s::boolean AND security_code=ANY\(%s::text\[\]\)\)/, '定向补全未强制刷新指定代码的最新公告');
assert.match(source, /quality = update_quality\(cur, date\.fromisoformat\(args\.today\)/, '定向补全后没有重新计算资料质量状态');
assert.match(source, /business_exposure/, '发行阶段质量没有覆盖业务赛道');
assert.match(source, /"quality_status": "passed"/, 'IPO事实分区缺少质量通过状态');
assert.match(source, /"target_date": target_date/, 'IPO事实分区缺少目标日期');
assert.match(source, /"security_set_hash": security_set_hash/, 'IPO事实分区缺少证券集合哈希');
assert.match(source, /"ingestion_run_id": run_id/, 'IPO事实分区缺少采集批次');
assert.match(source, /"missing_listing_date_count": missing_listing_date_count/, 'IPO事实分区缺少上市日缺失诊断');

// 批次3：IPO 的 SQL 已整段迁入 server/repositories/ipoRepository.js，
// 路由保留业务编排与报告拼装。字段级断言需同时覆盖两处，否则迁移会静默丢字段。
const routeSource = fs.readFileSync(path.join(__dirname, '..', 'routes', 'ipo.js'), 'utf8')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'repositories', 'ipoRepository.js'), 'utf8');
const { readServiceSource } = require('./helpers/service-source');
const hkexSource = readServiceSource('hkexIpo');
assert.match(routeSource, /history_stage/, '新股历史没有阶段字段');
assert.match(routeSource, /field_status/, '新股历史没有字段质量状态');
assert.match(routeSource, /loadStockCalendar\(days\)/, '打新日历没有读取历史事实表');
assert.match(routeSource, /h\.ipo_date <= to_char\(\(timezone\('Asia\/Shanghai', now\(\)\)\)::date/, '新股历史仍只按上市日过滤');
assert.match(routeSource, /'industry', CASE WHEN[\s\S]*ipo_date[\s\S]*'missing'/, '发行阶段行业缺失没有标记为待补全资料');
assert.match(routeSource, /jsonb_typeof\(\$\{alias\}\.business_exposure->'exposures'\)[\s\S]*jsonb_array_length\(\$\{alias\}\.business_exposure->'exposures'\) > 0/, '空业务赛道数组仍被标记为完整');
assert.match(routeSource, /buildCnStockLiveReport/, '个股详情没有实时读取已入库发行资料');
assert.match(routeSource, /尚未公布数据/, '个股详情没有区分发行结果待公布字段');
assert.match(routeSource, /'oversubscribe_multiple'/, '新股历史没有超额认购倍数状态字段');
assert.match(routeSource, /网上中签率/, '个股详情没有展示公告中签率');
assert.match(routeSource, /超额认购倍数/, '个股详情没有展示公告申购倍数');
assert.match(routeSource, /document_parse_failed/, '新股资料报告没有区分文档解析失败');
assert.match(routeSource, /document_field_absent/, '新股资料报告没有区分原文未披露字段');
assert.match(routeSource, /Object\.keys\(missingLabels\)/, '来源暂不可用的资料字段没有进入报告诊断区');
assert.match(routeSource, /security_name_cn/, '港股历史没有中文名称字段');
assert.match(routeSource, /COUNT\(\*\)::int AS total FROM ipo_history h/, 'A股历史没有返回总数');
assert.match(routeSource, /LIMIT \$1 OFFSET \$2/, 'A股历史没有按 offset 分页');
assert.match(routeSource, /actual_return/, '港股历史没有实际涨幅字段');
assert.match(routeSource, /lot_profit/, '港股历史没有单签收益字段');
assert.match(routeSource, /online_lottery_rate/, '港股历史没有一手中签率字段');
assert.match(routeSource, /allotment_at/, '港股历史没有配售结果日期字段');
assert.match(routeSource, /expectedEvents,listingDate,date/, '港股日历和历史没有读取招股书预计上市日');
assert.match(routeSource, /is_estimated/, '预计上市日没有和实际上市日区分');
assert.match(routeSource, /expected_allotment_date/, '港股历史没有读取预计配发结果日');
assert.match(routeSource, /application_fee_hkd/, '港股历史没有申请费用字段');
assert.match(routeSource, /brokerage_fee_hkd/, '港股历史没有佣金字段');
assert.match(routeSource, /public_oversubscription/, '港股历史没有超额认购倍数字段');
assert.match(routeSource, /greenshoe_details/, '港股历史没有绿鞋保护字段');
assert.match(routeSource, /greenshoe_protection_ratio/, '港股历史没有绿鞋保护比例字段');
assert.match(routeSource, /greenshoe_final_public_offer_shares/, '港股历史没有最终公开发售股数字段');
assert.match(hkexSource, /overAllocatedShares[\s\S]*publicOfferShares/, '绿鞋比例缺少历史缺口补全条件');
assert.match(hkexSource, /finalPublicOfferShares/, '港股配发没有保存回拨后最终公开发售股数');
assert.match(hkexSource, /final_public_offer_after_reallocation/, '绿鞋比例没有锁定回拨后最终公开发售口径');
const ipoPageSource = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'ipo.js'), 'utf8');
assert.match(ipoPageSource, /招股价\/最终发行价（港元）/, '港股招股上限和最终发行价没有分开标注');
assert.match(ipoPageSource, /function ipoHkIssuePriceCell/, '港股发行价没有区分招股价口径');
assert.match(ipoPageSource, /ipoHkStageLabel/, '港股阶段没有中文映射');
assert.match(ipoPageSource, /ipoIntegerCell/, '港股每手股数没有整数格式化');
assert.match(ipoPageSource, /ipoHkAllotmentCell/, '港股配售结果没有展示日期和一手中签率');
assert.match(ipoPageSource, /申请费用（含佣金及征费，港元）/, '港股申请费用标题没有说明口径');
assert.match(ipoPageSource, /预测涨幅.*实际涨幅.*单签收益（港元）/, '港股历史缺少三项表现列');
assert.match(ipoPageSource, /超额认购倍数/, '港股历史缺少超额认购倍数列');
assert.match(ipoPageSource, /ipoHkGreenshoeCell/, '港股历史缺少绿鞋保护展示');
assert.match(ipoPageSource, /绿鞋\/公开发售/, '港股历史没有展示绿鞋保护比例');
assert.match(ipoPageSource, /ratioRaw === null/, '绿鞋比例空值不能误显示为 0%');

const bondSource = fs.readFileSync(path.join(__dirname, '..', 'services', 'bondDataService.js'), 'utf8');
assert.match(bondSource, /first_day_return/, '新债历史没有首日表现质量状态');
assert.match(bondSource, /history_stage/, '新债历史没有阶段字段');
assert.match(bondSource, /data_as_of/, '新债历史没有数据日期');
const fetchSource = fs.readFileSync(path.join(__dirname, '..', '..', 'ipo-report', 'ipo_lib_fetch.py'), 'utf8');
assert.match(fetchSource, /existing_industry=None/, '详情补全没有复用已有行业值');
assert.match(fetchSource, /_split_embedded_industry/, '旧主营文本未拆分行业字段');
assert.match(fetchSource, /仪器仪表/, '行业PE缺少仪器仪表行业别名');
assert.match(fetchSource, /招股意向书/, 'IPO文档识别未覆盖招股意向书');
assert.match(fetchSource, /issuance_risk_announcement/, 'IPO风险特别公告未纳入资料识别');
assert.match(fetchSource, /_cninfo_ipo_issuance_candidates/, '交易所未命中时没有使用已准入的巨潮发行公告备源');
assert.match(fetchSource, /industry_pe_as_of/, '行业PE公告基准日没有保留');
assert.match(fetchSource, /if \(need_industry or need_industry_pe\)/, '仅缺行业PE时没有先读取发行公告');
assert.match(fetchSource, /main_business_diagnostic/, '主营业务缺口没有保存来源诊断');
assert.match(fetchSource, /industry_pe_diagnostic/, '行业PE缺口没有保存来源诊断');
assert.doesNotMatch(fetchSource, /range\(1, 7\)/, '招股书检索仍固定只翻 6 页');
assert.doesNotMatch(fetchSource, /main_business.*\[:200\]/, '主营业务仍被固定截断为 200 字');
const ipoSyncSource = fs.readFileSync(path.join(__dirname, '..', '..', 'ipo-report', 'ipo_history_sync.py'), 'utf8');
assert.match(ipoSyncSource, /issue_pe_status.*pending/, '空发行PE仍可能被上市日期直接推断为亏损');
const liquiditySyncSource = fs.readFileSync(path.join(__dirname, '..', '..', 'ipo-report', 'sync_bond_listing_liquidity.py'), 'utf8');
assert.match(liquiditySyncSource, /source_code LIKE %s/, '可转债流通规模查询中的百分号未改为参数传值');
assert.match(liquiditySyncSource, /params\.append\("cninfo%"\)/, '可转债来源筛选参数未绑定到SQL');
const sectorSource = fs.readFileSync(path.join(__dirname, '..', '..', 'ipo-report', 'ipo_lib_sector.py'), 'utf8');
assert.match(sectorSource, /电子测量仪器/, '电子测量仪器未纳入赛道识别');
assert.match(sectorSource, /classification_status/, '赛道分类未区分行业兜底与资料缺失');

const firstDaySource = fs.readFileSync(path.join(__dirname, '..', '..', 'ipo-report', 'backfill_bond_firstday.py'), 'utf8');
assert.match(firstDaySource, /NOT EXISTS/, '新债上市表现补偿未按事实表缺口筛选');
assert.match(firstDaySource, /"remaining"/, '新债上市表现补偿没有输出剩余缺口');
const issueResultSource = fs.readFileSync(path.join(__dirname, '..', '..', 'ipo-report', 'backfill_bond_shd.py'), 'utf8');
assert.match(issueResultSource, /online_purchase_accounts_10k=COALESCE\(%s,/, '发行结果户数回填单位被重复缩放');
assert.match(issueResultSource, /res_ann_date::date <= CURRENT_DATE/, '发行结果补全没有按结果公告到期时间筛选');
assert.match(issueResultSource, /re\.sub\(r'\\s\+'/, '发行结果 PDF 拆行会导致申请户数漏解析');
assert.match(issueResultSource, /source_field_unavailable/, '发行结果缺口没有质量分类');
assert.match(firstDaySource, /listing_date < CURRENT_DATE/, '首日表现补全会误处理尚未形成首日行情的债券');
assert.match(firstDaySource, /source_unavailable/, '首日表现缺口没有质量分类');

const slotSource = fs.readFileSync(path.join(__dirname, '..', 'services', 'jobScheduleSlots.js'), 'utf8')
    + fs.readFileSync(path.join(__dirname, '..', 'repositories', 'jobScheduleSlotsRepository.js'), 'utf8')
    + fs.readFileSync(path.join(__dirname, '..', 'repositories', 'jobScheduleSlotsRepository.js'), 'utf8');
assert.match(slotSource, /resultSummary\?\.window_end/, '任务成功判定未使用同步结果日期兜底');
const orchestratorSource = fs.readFileSync(path.join(__dirname, '..', 'services', 'jobOrchestrator.js'), 'utf8')
    + fs.readFileSync(path.join(__dirname, '..', 'repositories', 'jobOrchestratorRepository.js'), 'utf8')
    + fs.readFileSync(path.join(__dirname, '..', 'repositories', 'jobOrchestratorRepository.js'), 'utf8');
assert.match(orchestratorSource, /\['fresh', 'already-ran-today'\]/, '已完成任务仍会被当作跳过反复补偿');
const historyJobSource = fs.readFileSync(path.join(__dirname, '..', 'jobs', 'ipoHistorySync.js'), 'utf8')
    + fs.readFileSync(path.join(__dirname, '..', 'repositories', 'ipoHistorySyncRepository.js'), 'utf8');
assert.match(historyJobSource, /parseTushareFailovers/, 'Python 成功切备用后的接口标记未进入 Node 解析链');
assert.match(historyJobSource, /notifyTushareFailovers/, 'Python 成功切备用后的接口告警未接入');
assert.match(historyJobSource, /let scheduleMarker = mode === 'enrichment'/, 'IPO 失败路径必须保留可用的计划标记，不能因块级作用域异常丢失失败状态');
assert.match(historyJobSource, /mode === 'prediction_ready' \? '16:30'/, '上市前预测缺口没有独立计划标记');
assert.match(orchestratorSource, /claimed\.job_code === 'ipo_history_sync' && Array\.isArray\(claimed\.request_payload && claimed\.request_payload\.targetCodes\)[\s\S]*?targetCodes: claimed\.request_payload\.targetCodes/, 'IPO 事实 Runner 未接收任务槽位中的定向代码');
assert.match(orchestratorSource, /claimed\.job_code === 'ipo_history_sync' && Array\.isArray\(claimed\.request_payload && claimed\.request_payload\.targetFields\)[\s\S]*?targetFields: claimed\.request_payload\.targetFields/, 'IPO 事实 Runner 未接收定向重解析字段');
assert.match(historyJobSource, /--target-fields/);
assert.match(ipoSyncSource, /force_fields=target_fields/);
assert.match(ipoSyncSource, /include_result_fields=not bool\(target_fields\)/);
const bondJobSource = readServiceSource('convertibleBondAnalysis');
assert.match(bondJobSource, /const result = await syncConvertibleBondUniverse\(reason, \{ targetTradeDate \}\)/, '可转债任务没有向调度器返回结果水位');
assert.match(bondJobSource, /backfillBondIssueResults/, '新债发行结果没有进入自动补全链路');
assert.match(bondJobSource, /BOND_ISSUE_RESULT_SCRIPT/, '新债发行结果补全脚本未接入');
assert.match(bondJobSource, /backfillBondListingLiquidity/, '新债流通规模没有进入现有生命周期同步链路');
assert.match(bondJobSource, /BOND_LIQUIDITY_SCRIPT/, '新债流通规模补全脚本未接入');
assert.match(bondJobSource, /findBondListingLiquidityGaps/, '新债流通规模没有按目标上市日做覆盖核验');
assert.match(bondJobSource, /DATASET_INCOMPLETE/, '流通规模目标缺口没有进入数据质量失败路径');
assert.match(bondJobSource, /publishDatasetCodes/, '早间公告槽位没有与17:30流通规模发布边界隔离');
const liquiditySource = fs.readFileSync(path.join(__dirname, '..', '..', 'ipo-report', 'sync_bond_listing_liquidity.py'), 'utf8');
assert.match(liquiditySource, /event_type='listing'/, '流通规模补全没有按上市事件增量筛选');
assert.match(liquiditySource, /l\.instrument_id IS NULL/, '流通规模补全没有跳过已入库事实');
assert.match(liquiditySource, /if code not in forced_codes and cached and cached\.get\("source_code"\) in \("sse", "szse"\)/, '普通增量跳过交易所已核实事实的规则缺失');
assert.match(liquiditySource, /source_code LIKE %s/, '普通增量没有识别旧 CNINFO 流通规模事实');
assert.match(fetchSource, /_parse_listed_bond_quantity/, '上市公告书明确上市数量没有解析兜底');
assert.match(fetchSource, /listed_quantity_fallback/, '上市数量兜底没有保留质量标记');
assert.match(fetchSource, /_fetch_exchange_placing_result/, '流通规模补全没有先调用交易所主源');
assert.match(fetchSource, /_fetch_cninfo_placing_result/, '流通规模补全没有保留 CNINFO 兜底');
assert.match(fetchSource, /exchange_result = _fetch_exchange_placing_result[\s\S]*?if exchange_result[\s\S]*?status\"\) == \"ok\"[\s\S]*?return exchange_result[\s\S]*?cninfo_result = _fetch_cninfo_placing_result/, 'CNINFO 没有严格排在交易所主源之后');

const { readMigrationSource } = require('./helpers/migration-source');
const migrationSource = readMigrationSource();
assert.match(migrationSource, /071_deduplicate_instrument_events/, '重复发行事件没有独立迁移');
assert.match(migrationSource, /uq_instrument_events_business/, '发行事件缺少业务唯一约束');
const bondRefreshSource = fs.readFileSync(path.join(__dirname, '..', 'jobs', 'convertibleBondRefresh.js'), 'utf8')
    + fs.readFileSync(path.join(__dirname, '..', 'repositories', 'convertibleBondRefreshRepository.js'), 'utf8')
    + fs.readFileSync(path.join(__dirname, '..', 'services', 'pythonRunner.js'), 'utf8');
assert.match(bondRefreshSource, /ipo-report.*venv.*bin.*python/s, '估值任务没有 Linux Python 解释器兜底');

const reportSource = fs.readFileSync(path.join(__dirname, '..', '..', 'ipo-report', 'ipo_lib_report.py'), 'utf8');
assert.match(reportSource, /所属行业/, '新股日报详情未展示所属行业');
assert.match(reportSource, /CIRCULATION_SCALE_PENDING_TEXT/, '流通规模缺失仍会把内部错误码直接展示给用户');
assert.match(reportSource, /prediction_stage="issuance"/, '申购阶段没有生成可能涨幅预测');
assert.match(reportSource, /result_fields_pending/, '申购阶段没有标记尚未公布的结果字段');
assert.match(reportSource, /ipo_date=COALESCE\(\?, ipo_date\)/, '日报详情保存仍遗漏 ipo_date');
assert.match(reportSource, /def reconcile_report_calendar_sets\(/, '日报发布前缺少日历证券集合对账');
assert.match(reportSource, /拒绝发布并保留上一份有效结果/, '集合不一致时没有拒绝覆盖旧日报');
const datasetRegistrySource = fs.readFileSync(path.join(__dirname, '..', 'services', 'datasetPartitionRegistry.js'), 'utf8');
assert.match(datasetRegistrySource, /bond_listing_liquidity/, '流通规模没有登记为正式数据集');
const jobDefinitionsSource = fs.readFileSync(path.join(__dirname, '..', 'services', 'jobDefinitions.js'), 'utf8');
assert.match(jobDefinitionsSource, /bond_listing_liquidity/, '日报和公告任务契约没有声明流通规模数据集');

console.log('OK ipo-history-sync: 增量窗口、失败保留、18:00核心事实和19:30补全调度均已覆盖');


// Execute the real Runner with an isolated process stub: targeted mode must retain field scope.
(async () => {
  const vm = require('vm');
  const { EventEmitter } = require('events');
  const runnerPath = path.join(__dirname, '..', 'jobs', 'ipoHistorySync.js');
  let capturedArgs, capturedEnv;
  const sandbox = {
    module: { exports: {} }, __dirname: path.dirname(runnerPath), process,
    console: { log() {} }, setTimeout, clearTimeout,
    require(name) {
      if (name === '../db') return {
        pool: { query: async () => ({ rows: [] }) }, tryClaimJob: async () => true,
        releaseJob: async () => {}, startJobRun: async () => 123, finishJobRun: async () => {},
      };
      if (name === '../services/externalApiConfig') return {
        getProviderRuntime: async () => ({}), notifyTushareFailover: async () => {},
      };
      if (name === 'child_process') return { spawn(executable, args, options) {
        capturedArgs = args; capturedEnv=options.env;
        const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
        queueMicrotask(() => {
          child.stdout.emit('data', Buffer.from(JSON.stringify({
            ok: true, mode: 'targeted', stageComplete: true,
            codes: args[args.indexOf('--target-codes') + 1].split(','),
            targetFields: args[args.indexOf('--target-fields') + 1].split(','),
          })));
          child.emit('close', 0);
        });
        return child;
      } };
      return require(name);
    },
  };
  vm.runInNewContext(fs.readFileSync(runnerPath, 'utf8'), sandbox, { filename: runnerPath });
  const result = await sandbox.module.exports.runIpoHistorySync('manual-release', '2026-10-07', {
    mode: 'targeted', targetCodes: ['301569'], targetFields: ['industry'],
  });
  const valueOf = flag => capturedArgs[capturedArgs.indexOf(flag) + 1];
  assert.strictEqual(valueOf('--mode'), 'enrichment', '定向请求必须进入资料阶段');
  assert.strictEqual(valueOf('--target-codes'), '301569');
  assert.strictEqual(valueOf('--target-fields'), 'industry', '定向行业范围不能丢失');
  assert.strictEqual(valueOf('--today'), '2026-10-07');
  assert.ok(capturedArgs.includes('--apply-targeted') && capturedArgs.includes('--confirm-production'));
  const { getJobDefinition, stageCompletionEvidence } = require('../services/jobDefinitions');
  assert.strictEqual(stageCompletionEvidence(getJobDefinition('ipo_history_sync'), result, {
    mode: 'targeted', targetCodes: ['301569'], targetFields: ['industry'],
  }), true, '实际Runner返回值必须满足原targeted完成契约');
  console.log('IPO targeted Runner retains industry field scope and completion evidence');
  const firstDayResult = await sandbox.module.exports.runIpoHistorySync('manual-first-day', '2026-09-30', {
    mode: 'targeted', targetCodes: ['001246', '301716'], targetFields: ['ld_close_change'],
  });
  assert.strictEqual(valueOf('--target-fields'), 'ld_close_change', '首日涨幅独立阶段不能扩大为资料补全');
  assert.strictEqual(valueOf('--target-codes'), '001246,301716');
  assert.strictEqual(valueOf('--today'), '2026-09-30');
  assert.strictEqual(firstDayResult.mode, 'targeted');
  assert.strictEqual(stageCompletionEvidence(getJobDefinition('ipo_history_sync'), firstDayResult, {
    mode: 'targeted', targetCodes: ['001246', '301716'], targetFields: ['ld_close_change'],
  }), true, '首日涨幅须满足原定向范围和阶段完成契约');
  console.log('IPO first-day Runner retains exact target codes, date and field scope');
  const taxonomyRequest = { mode: 'targeted', targetCodes: ['688845'], targetFields: ['sw2021'] };
  const taxonomyResult = await sandbox.module.exports.runIpoHistorySync('manual-sw2021', '2026-12-03', taxonomyRequest);
  assert.strictEqual(valueOf('--target-fields'), 'sw2021');
  assert.strictEqual(valueOf('--target-codes'), '688845');
  assert.strictEqual(stageCompletionEvidence(getJobDefinition('ipo_history_sync'), taxonomyResult, taxonomyRequest), true);
  const correction={type:'ipo_chain_evidence',chainEvidenceRecords:[{code:'301569',url:'https://www.szse.cn/issuer.pdf',content_hash:'a'.repeat(64)}]};
  const encode=sandbox.module.exports.reviewedChainCorrection;
  assert.throws(()=>encode(correction,['301569'],['industry']),/只能用于/);
  assert.throws(()=>encode(correction,['301001'],['business_exposure']),/绑定唯一/);
  assert.throws(()=>encode({...correction,chainEvidenceRecords:[...correction.chainEvidenceRecords,...correction.chainEvidenceRecords]},['301569'],['business_exposure']),/绑定唯一/);
  await sandbox.module.exports.runIpoHistorySync('manual-evidence','2026-10-10',{
    mode:'targeted',targetCodes:['301569'],targetFields:['business_exposure'],manualCorrection:correction,
  });
  assert.strictEqual(capturedEnv.IPO_CHAIN_EVIDENCE_CORRECTION,JSON.stringify(correction.chainEvidenceRecords),'实际Runner必须只传递已校验定向原文证据');
  console.log('IPO chain correction retains exact scope and original document evidence');

  const { pool } = require('../db/connection');
  const { listMissingListedIpoIndustries } = require('../repositories/ipoHistorySyncRepository');
  const { upsertIndustryPath } = require('../repositories/industryRepository');
  const { refreshListedIpoIndustries } = require('../jobs/ipoHistorySync');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const fixtures = [
      ['989841', '2026-12-02', true], ['989842', '2026-12-03', true],
      ['920993', '2026-12-02', true], ['989843', '2026-12-02', false], ['989844', '2026-12-02', true],
    ];
    const companyIds = new Map();
    for (const [code, listingDate, pending] of fixtures) {
      const [{ instrument_id: instrumentId }] = (await client.query(
        "INSERT INTO core.instruments(canonical_code, asset_class, market, list_date) VALUES($1, 'stock', 'CN', $2) RETURNING instrument_id",
        [code + (code === '920993' ? '.BJ' : '.SH'), listingDate])).rows;
      for (const [label, validFrom] of [
        ['current', listingDate], ['legacy', code === '989844' ? listingDate : null],
      ]) {
        const [{ company_id: companyId }] = (await client.query(
          'INSERT INTO core.companies(legal_name) VALUES($1) RETURNING company_id', [code + label])).rows;
        await client.query('INSERT INTO core.company_instruments(company_id,instrument_id,valid_from) VALUES($1,$2,$3)',
          [companyId, instrumentId, validFrom]);
        if (label === 'current') companyIds.set(code, companyId);
      }
      const payload = pending ? { industry_taxonomies: { SW2021: { status: 'pending_not_due' } } } : {};
      await client.query(`INSERT INTO ipo_history(security_code,security_name,market_code,ipo_status,instrument_id,ipo_date,listing_date,industry,industry_pe,source_payload)
        VALUES($1,'IPO测试','CN','listed',$2,'2026-11-25',$3,'仪器仪表制造业',52.24,$4::jsonb)`, [code, instrumentId, listingDate, payload]);
    }
    const list = async (date, codes) => (await listMissingListedIpoIndustries(date, codes, client))
      .filter(row => companyIds.has(row.security_code));
    const { TOXIC_FIXTURES } = require('./helpers/regression-harness');
    const date = '2026-12-03';
    const pgDate = TOXIC_FIXTURES.PG_TIMESTAMPTZ_TRADING();
    assert.deepStrictEqual(await list(pgDate, ['920993']), [], 'PG Date 查询也应排除北交所');
    assert.deepStrictEqual(await list(date, ['920993']), [], '暂停北交所申万定向和自动请求');
    const context = { businessDate: date, mode: 'prediction_ready', targetCodes: [], targetFields: [] };
    const calls = [];
    const deps = {
      now: new Date('2026-12-03T10:00:00Z'), list,
      read: async options => {
        calls.push(options);
        if (options.tsCode === '989843.SH') {
          return { sourceCode: 'lixinger_official', industry_nodes: [{ code: '990100', name: '测试二级行业', level: 2 }] };
        }
        if (options.tsCode !== '989841.SH') return null;
        return { sourceCode: 'lixinger_official', industry_nodes: [
          { code: '990000', name: '测试一级行业', level: 1 },
          { code: '990100', name: '测试二级行业', level: 2 },
        ] };
      },
      persist: input => upsertIndustryPath(input, client),
    };
    assert.deepStrictEqual(await refreshListedIpoIndustries({ ...context, mode: 'core' }, deps), []);
    assert.deepStrictEqual(await refreshListedIpoIndustries({ ...context, businessDate: '2026-12-02' }, deps), []);
    assert.deepStrictEqual(await refreshListedIpoIndustries({ ...context, targetFields: ['industry_pe'] }, deps), []);
    assert.deepStrictEqual(calls, []);
    assert.deepStrictEqual(await refreshListedIpoIndustries(context, deps), [
      { code: '989841', status: 'collected' }, { code: '989844', status: 'issuer_unresolved' },
    ]);
    assert.deepStrictEqual(calls, [{ tsCode: '989841.SH', asOfDate: date, officialOnly: true }]);
    assert.deepStrictEqual((await list(date, [])).map(row => row.security_code), ['989844']);
    const [{ industry, industry_pe: pe, company_id: companyId }] = (await client.query(`
      SELECT h.industry,h.industry_pe,m.company_id
        FROM ipo_history h JOIN core.company_instruments i USING(instrument_id)
        JOIN core.company_industry_memberships m USING(company_id)
        JOIN core.industry_nodes n USING(industry_node_id)
       WHERE h.security_code='989841' AND n.industry_code='990100'`)).rows;
    assert.strictEqual(industry, '仪器仪表制造业');
    assert.strictEqual(Number(pe), 52.24);
    assert.strictEqual(companyId, companyIds.get('989841'));
    assert.deepStrictEqual(await refreshListedIpoIndustries({ ...context, mode: 'enrichment', targetCodes: ['989843'], targetFields: ['sw2021'] }, deps),
      [{ code: '989843', status: 'industry_path_unavailable' }]);
    assert.deepStrictEqual((await list(date, ['989843'])).map(row => row.security_code), ['989843']);
    console.log('IPO listed industry refresh covers issuer selection, date and field scope, shared write and missing source');
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
    await pool.end();
  }

})().catch(error => { console.error(error); process.exitCode = 1; });

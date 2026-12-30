const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { effectiveConversionPrice, classifyProgress } = require('../services/convertibleBondRedemptionService');
const { classifyCallEvent, eventParseComplete, pickInstrument, callItemsFromOfficialEvents } = require('../services/convertibleBondRedemptionSync');

assert.strictEqual(effectiveConversionPrice(10, [{ change_date: '2026-08-10', price_before: 10, price_after: 9 }], '2026-08-09'), 10);
assert.strictEqual(effectiveConversionPrice(10, [{ change_date: '2026-08-10', price_before: 10, price_after: 9 }], '2026-08-10'), 9);
assert.strictEqual(classifyProgress({ matchedDays: 15, requiredDays: 15, observationDays: 30, bars: Array(30).fill({}), triggerPrice: 12, closePrice: 13 }).status, 'met');
assert.strictEqual(classifyProgress({ matchedDays: 3, requiredDays: 15, observationDays: 30, bars: Array(30).fill({}), triggerPrice: 12, closePrice: 11 }).status, 'tracking');
assert.strictEqual(classifyProgress({ matchedDays: 3, requiredDays: 15, observationDays: 30, bars: [], triggerPrice: 12, closePrice: 11 }).dataStatus, 'incomplete');
assert.strictEqual(classifyProgress({ matchedDays: 3, requiredDays: 15, observationDays: 30, expectedObservationDays: 28,
  bars: Array(28).fill({}), triggerPrice: 12, closePrice: 11,
  missingDates: ['2026-07-14', '2026-07-15'], suspendedDates: ['2026-07-14', '2026-07-15'] }).dataStatus, 'complete');
assert.deepStrictEqual(classifyProgress({ locked: true, matchedDays: 30, requiredDays: 15, observationDays: 30,
  bars: Array(30).fill({}), triggerPrice: 12, closePrice: 13 }), { status: 'not_active', dataStatus: 'complete', distance: null });
assert.deepStrictEqual(classifyProgress({ notActive: true, matchedDays: 0, requiredDays: 15, observationDays: 30,
  bars: [], triggerPrice: 12, closePrice: null }), { status: 'not_active', dataStatus: 'complete', distance: null });
assert.strictEqual(eventParseComplete('exercise', { decisionDate: '2026-08-07' }), true);
assert.strictEqual(eventParseComplete('exercise', {}), false);
assert.strictEqual(eventParseComplete('implementation', { lastTradeDate: '2026-08-31', lastConversionDate: '2026-09-03' }), true);
assert.strictEqual(eventParseComplete('implementation', { lastTradeDate: '2026-08-31' }), false);
assert.strictEqual(classifyCallEvent('南方航空关于“南航转债”到期兑付暨摘牌的第三次提示性公告'), 'implementation');
assert.strictEqual(classifyCallEvent('洽洽食品关于“洽洽转债”即将到期及停止交易的提示性公告'), 'implementation');
assert.strictEqual(classifyCallEvent('关于使用部分闲置自有资金进行现金管理到期赎回的公告'), null);
assert.strictEqual(classifyCallEvent('关于使用可转债闲置募集资金进行现金管理到期赎回的进展公告'), null);
assert.strictEqual(classifyCallEvent('关于华源转债满足赎回条件但无法实施有条件赎回的公告'), 'waive');
assert.strictEqual(classifyCallEvent('关于预计触发可转债赎回条件的提示性公告'), 'warning');
assert.strictEqual(classifyCallEvent('楚天科技:关于预计触发可转债转股价格向下修正条件的提示性公告'), null);
assert.strictEqual(classifyCallEvent('关于可转债到期兑付结果暨股份变动的公告'), 'completion');
assert.strictEqual(eventParseComplete('completion', { decisionDate: '2026-09-01' }), true);
assert.strictEqual(pickInstrument({ title: '关于转债的公告' }, [
  { instrument_id: 1, bond_name: '甲转债', security_code: '123001' },
  { instrument_id: 2, bond_name: '乙转债', security_code: '123002' },
]), null);
// 到期兑付结果、终止上市这类公告发生在退市之后：候选池若只放「在市」债，公告永远匹配不到证券，
// 会一直计成 unmatched_security，让强赎投影恒为 stale、17:30 日历阶段永不完成。
// 这里钉住两点：①匹配函数对已退市债同样按简称唯一命中；②候选查询不再按 status='listed' 过滤。
assert.strictEqual(pickInstrument({ title: '浙江华海药业股份有限公司关于“华海转债”到期兑付结果暨股份变动的公告' }, [
  { instrument_id: 123, bond_name: '华海转债', security_code: '110076', status: 'delisted' },
  { instrument_id: 456, bond_name: '华海转2', security_code: '110077', status: 'listed' },
]), 123);

const root = path.join(__dirname, '..', '..');
const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const page = fs.readFileSync(path.join(root, 'public', 'js', 'bond-redemption.js'), 'utf8');
// 批次4：强赎页已拆为 View（渲染）与 Presenter（状态/取数），取数断言指向 presenter。
const presenter = fs.readFileSync(path.join(root, 'public', 'js', 'presenters', 'bond-redemption-presenter.js'), 'utf8');
const redemptionCss = fs.readFileSync(path.join(root, 'public', 'css', 'bond-redemption.css'), 'utf8');
const safetyCss = fs.readFileSync(path.join(root, 'public', 'css', 'bond-safety.css'), 'utf8');
const cycle = fs.readFileSync(path.join(root, 'public', 'js', 'bond-cycle.js'), 'utf8');
const { readMigrationSource } = require('./helpers/migration-source');
const migration = readMigrationSource();
const stockAnalysis = fs.readFileSync(path.join(root, 'server', 'services', 'stockAnalysis.js'), 'utf8')
  + fs.readFileSync(path.join(root, 'server', 'repositories', 'stockAnalysisRepository.js'), 'utf8')
  // 批次4：采集函数已迁入数据接入层，分页完整性等采集断言需同时覆盖适配器（业务口径未变，只改实现位置）。
  + '\n' + fs.readFileSync(path.join(root, 'server', 'dataAccess', 'adapters', 'announcementSourceAdapter.js'), 'utf8');
const list = fs.readFileSync(path.join(root, 'server', 'services', 'convertibleBondListService.js'), 'utf8')
  + fs.readFileSync(path.join(root, 'server', 'repositories', 'convertibleBondListServiceRepository.js'), 'utf8')
  + fs.readFileSync(path.join(root, 'server', 'repositories', 'convertibleBondListServiceRepository.js'), 'utf8');
const { readServiceSource } = require('./helpers/service-source');
const analysis = readServiceSource('convertibleBondAnalysis');
const valuation = fs.readFileSync(path.join(root, 'server', 'services', 'convertibleBondValuationService.js'), 'utf8')
  + fs.readFileSync(path.join(root, 'server', 'repositories', 'convertibleBondValuationServiceRepository.js'), 'utf8');
const runner = fs.readFileSync(path.join(root, 'server', 'services', 'jobRunners.js'), 'utf8');

assert.ok(html.includes('data-sub="redemption"') && html.includes('id="sub-bond-redemption"'));
assert.ok(html.includes('js/bond-redemption.js?v=__APP_VERSION__'), '强赎页面脚本必须随发版自动换缓存版本');
assert.ok(html.includes('value="not_active">暂不适用</option>'), '强赎页必须可筛选转股期前的暂不适用状态');
assert.ok(html.includes('id="bond-redemption-search" name="bond-redemption-search"') && html.includes('data-autofill-ignore'), '强赎搜索框必须明确为非认证输入');
assert.ok(presenter.includes('/api/bond-redemption') && page.includes('biz-table'));
assert.ok(presenter.includes('/api/bond-redemption?limit=2000'), '强赎页必须读取完整的在市证券集合');
assert.ok(page.includes("'年' +") && page.includes('bondRedemptionDate(data.trade_date)'), '强赎页日期必须统一显示为中文年月日');
assert.ok(/\.bond-redemption-hero\s*\{[^}]*background:var\(--bg-surface\)[^}]*border:1px solid var\(--border-default\)/.test(redemptionCss), '强赎说明区必须沿用可转债功能页统一浅色卡片样式（用现行 --border-default 令牌）');
assert.ok(/\.bond-list-hero\s*\{[^}]*background:var\(--bg-surface\)[^}]*border:1px solid var\(--border-default\)/.test(safetyCss), '上市转债说明区必须沿用安全性说明区统一浅色卡片样式（用现行 --border-default 令牌，--border 已被设计系统移除）');
assert.ok(cycle.includes("sub === 'redemption'") && cycle.includes('loadBondRedemption'));
assert.ok(migration.includes('079_convertible_bond_redemption') && migration.includes('analytics.convertible_bond_call_latest'));
assert.ok(migration.includes('CREATE TABLE IF NOT EXISTS event.convertible_bond_call_events'));
assert.ok(migration.includes('CREATE VIEW analytics.convertible_bond_call_latest'));
assert.ok(migration.includes('081_convertible_bond_redemption_unified_status'), '必须有统一状态与条款窗口修复迁移');
assert.ok(migration.includes('082_stock_suspension_calendar') && migration.includes('stock_suspend_calendar'), '必须落库存股停牌日，避免误判行情缺失');
assert.ok(analysis.includes("s.asset_class='stock'") && analysis.includes('s.list_date IS NOT NULL'), '正股行情补水不得把无上市日期的历史映射纳入完整性门控');
assert.ok(migration.includes('084_convertible_bond_call_lifecycle_current_date') && migration.includes("THEN 'delisted'"), '强赎最后交易日过去后必须切换为历史退市');
assert.ok(migration.includes('085_convertible_bond_waive_announcement_status') && migration.includes('公告日不是截止日'), '最新不提前赎回公告必须覆盖触发结果');
assert.ok(migration.includes('086_convertible_bond_announcement_history_view') && migration.includes('analytics.convertible_bond_announcement_history'), '强赎、下修和转股价调整必须有统一公告事实视图');
assert.ok(migration.includes('088_convertible_bond_call_date_fallback') && migration.includes('历史公告中最近的明确日期'), '强赎日期缺失时必须从历史公告回填');
assert.ok(migration.includes('089_convertible_bond_call_formula_publication') && migration.includes('formula_version_not_published') && migration.includes("r.formula_version='call-v1'"), '强赎页面不得混用旧公式个券记录');
assert.ok(migration.includes('136_convertible_bond_redemption_status_parity') && migration.includes("THEN 'maturity_near'"), '最终强赎视图必须恢复临期状态');
assert.ok(migration.includes('147_convertible_bond_call_announcement_precedence')
  && migration.includes('latest_decision_event')
  && migration.includes("event_type IN ('exercise','implementation','waive','completion')")
  && migration.includes("COALESCE(e.event_type,r.official_status) IN ('exercise','implementation')"),
  '已公告强赎不能被后续 warning 事件覆盖，提前赎回与到期赎回都必须保持 announced');
assert.ok(migration.includes('087_convertible_bond_waive_same_day_validity'), '同日公司公告与核查意见必须合并有效期');
assert.ok(migration.includes('CREATE VIEW public.bond_unified'));
const redemptionService = fs.readFileSync(path.join(root, 'server', 'services', 'convertibleBondRedemptionService.js'), 'utf8')
  + fs.readFileSync(path.join(root, 'server', 'repositories', 'convertibleBondRedemptionServiceRepository.js'), 'utf8');
const redemptionSync = fs.readFileSync(path.join(root, 'server', 'services', 'convertibleBondRedemptionSync.js'), 'utf8')
  + fs.readFileSync(path.join(root, 'server', 'repositories', 'convertibleBondRedemptionSyncRepository.js'), 'utf8');
const adminRoutes = fs.readFileSync(path.join(root, 'server', 'routes', 'admin.js'), 'utf8');
const suspensionSync = fs.readFileSync(path.join(root, 'server', 'services', 'convertibleBondSuspensionSync.js'), 'utf8')
  + fs.readFileSync(path.join(root, 'server', 'repositories', 'convertibleBondSuspensionSyncRepository.js'), 'utf8');
const callEventParser = fs.readFileSync(path.join(root, 'server', 'scripts', 'extractConvertibleBondCallEvent.py'), 'utf8');
assert.ok(redemptionService.includes('JOIN market.convertible_bond_daily_metrics dm'));
assert.ok(redemptionService.includes('m.trade_date=(SELECT MAX(trade_date) FROM market.convertible_bond_daily_metrics)'));
assert.ok(redemptionService.includes('PARTITION BY instrument_id,trade_date'), '正股日线必须先按交易日去重');
assert.ok(redemptionService.includes('expectedMarketDate') && redemptionService.includes('latestMarketDate < expectedMarketDate'), '强赎新鲜度必须纳入交易日历最新交易日');
assert.ok(redemptionService.includes('stock_suspend_calendar') && redemptionService.includes('suspended_dates') && redemptionService.includes('c.diagnostics'), '强赎计算必须区分停牌日与真正缺失日并返回诊断');
assert.ok(suspensionSync.includes('const rowMap = new Map') && suspensionSync.includes("mapped.suspend_type === 'S'"), '同日复牌/停牌重复返回必须先去重并优先保留停牌事实');
assert.ok(redemptionService.includes("WHEN 'announced' THEN 1 WHEN 'maturity_redeem' THEN 2 WHEN 'maturity_near' THEN 3")
  && redemptionService.includes("WHEN 'redemption_unconfirmed' THEN 4 WHEN 'met_pending' THEN 5"),
  '强赎列表排序必须先已公告强赎、再到期兑付、再临近到期、待确认、再已满足待确认（P-6 三类语义不打乱原相对顺序）');
assert.ok(analysis.includes("'即将到期'") && analysis.includes("'停止交易'") && analysis.includes("'到期兑付'"), '强赎公告检索必须覆盖到期赎回提示公告');
assert.ok(stockAnalysis.includes('rows.length >= announceCount') && stockAnalysis.includes('!Number.isFinite(announceCount)')
  && stockAnalysis.includes('seenPageSignatures') && !/maxPages\s*=\s*20/.test(stockAnalysis),
  '深交所公告分页必须按公告总数/短页/重复页判断完整性，不得写死页数');
assert.ok(redemptionSync.includes('eventParseComplete') && redemptionSync.includes('classified.length'), '强赎公告必须解析全部分类公告并按事件类型校验关键日期');
assert.ok(redemptionSync.includes('return null') && redemptionSync.includes('不能默认取第一只'), '同一正股多只转债时禁止模糊匹配');
assert.ok((redemptionCss.includes('color:#172033') || redemptionCss.includes('var(--bond-feature-text)') || redemptionCss.includes('var(--text-primary)')) && redemptionCss.includes('.bond-redemption-toolbar input,.bond-redemption-toolbar select') && redemptionCss.includes('font-size:13px'), '强赎卡片文字和输入控件必须沿用统一 UI 颜色与样式');
assert.ok(page.includes("['last_trade_date','停止交易日']") && page.includes("['last_conversion_date','停止转股日']") && !page.includes("['announcement_title','最新公告']"), '强赎表格应显示停止交易日、停止转股日并移除最新公告列');
assert.ok(callEventParser.includes('PARTIAL_DATE') && callEventParser.includes('停止交易日') && callEventParser.includes('停止转股日') && callEventParser.includes('call-event-v4') && callEventParser.includes('content_hash'), '强赎公告解析必须支持不重复年份的停止交易/停止转股日期并保留正文哈希');
assert.ok(list.includes('getLatestCallStateMap') && list.includes('JOIN public.bond_unified u'));
assert.ok(analysis.includes('getLatestCallState') && analysis.includes('call_status'));
{
  const bondListJs = fs.readFileSync(path.join(root, 'public', 'js', 'bond-list.js'), 'utf8');
  assert.ok(list.includes('call_status') && bondListJs.includes('bondLifecycleMark('), '上市列表必须复用统一强赎状态并展示名称标识');
  const { JSDOM } = require('jsdom');
  const listDom = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only' });
  listDom.window.escapeHtml = s => String(s == null ? '' : s);
  listDom.window.eval(fs.readFileSync(path.join(root, 'public', 'shared', 'bond-list-contract.js'), 'utf8'));
  listDom.window.eval(fs.readFileSync(path.join(root, 'public', 'shared', 'bond-marks.js'), 'utf8'));
  listDom.window.eval(bondListJs);
  const announcedHtml = listDom.window.bondListCell({
    bond_code: '110001', ts_code: '110001.SH', bond_name: '测试转债',
    call_status: 'announced', call_official_status: 'implementation',
    call_last_trade_date: '2026-12-30', call_last_conversion_date: '2026-12-31',
  }, 'bond_name');
  assert.ok(announcedHtml.includes('已公告强赎'), '已披露实施日期时上市列表必须展示已公告强赎标识');
  const decidedHtml = listDom.window.bondListCell({
    bond_code: '113643', ts_code: '113643.SH', bond_name: '风语转债',
    call_status: 'announced', call_official_status: 'exercise',
    call_last_trade_date: null, call_last_conversion_date: null,
  }, 'bond_name');
  assert.ok(decidedHtml.includes('已决定强赎（待实施公告披露）'), '未披露实施日期时上市列表必须展示已决定强赎（待实施公告披露）');
}
assert.ok(fs.readFileSync(path.join(root, 'public', 'js', 'bond-safety.js'), 'utf8').includes('bondLifecycleMark(row)'), '安全性列表必须展示名称标识');
assert.ok(valuation.includes('call_status') && fs.readFileSync(path.join(root, 'public', 'js', 'bond-valuation.js'), 'utf8').includes('bondLifecycleMark('), '估值列表必须复用统一强赎状态并展示名称标识');
assert.ok(analysis.includes('callDelisted') && analysis.includes('effectiveDelistDate'), '股债分析必须识别已强赎且已停止交易的历史转债');
assert.ok(runner.includes("convertible_bond_announcement_history_sync")
  && analysis.includes("require('./convertibleBondRedemptionSync').syncConvertibleBondCallAnnouncements"),
  '强赎公告必须由统一可转债公告任务采集并分发');
assert.ok(valuation.includes('JOIN public.bond_unified u'));
assert.ok(redemptionSync.includes('convertible_bond_call_projection:call-event-v4') && redemptionSync.includes('event.documents')
  && redemptionSync.includes('pending_old_parser'), '强赎同步必须独立维护正文解析水位、文档缓存和旧解析器积压');
assert.strictEqual(callItemsFromOfficialEvents([{ instrument_id: 319, source_number: 'replay-1', url: 'https://static.cninfo.com.cn/replay.pdf' }])[0].instrumentId, 319,
  '缓存回放必须保留已有事件的证券身份，不能因正股代码缺失重新模糊匹配');
assert.strictEqual(callItemsFromOfficialEvents([{ instrument_id: 319, source_number: 'replay-2', url: 'https://static.cninfo.com.cn/finalpage/2026-08-08/replay.pdf', announcementTime: 1786118400000 }])[0].announcedAt, '2026-08-08',
  '公告回放必须优先使用官方公告时间，不能把 PostgreSQL Date 对象回退成批次起始日');
assert.strictEqual(callItemsFromOfficialEvents([{ instrument_id: 319, source_number: 'replay-3', event_date: '2026-08-08', url: 'https://static.cninfo.com.cn/finalpage/2026-08-09/replay.pdf' }])[0].announcedAt, '2026-08-09',
  '缓存回放应优先使用官方 PDF URL 日期，不能保留旧缓存的错误公告日');
assert.ok(/SELECT e\.instrument_id AS "instrumentId"/.test(redemptionSync), '缓存重解析查询必须携带已有事件证券身份');
// old_count 只看解析版本，不得把当前版本下 parse_status 未完成的记录再算一遍积压。
{
  const oldCountFilter = (redemptionSync.match(/COUNT\(\*\) FILTER \(WHERE[\s\S]*?\)::int AS old_count/) || [''])[0];
  assert.ok(/parser_version/.test(oldCountFilter) && !/parse_status/.test(oldCountFilter),
    '旧解析器积压统计不能把当前解析器的 partial 结果重复计入');
}
assert.ok(/COUNT\(\*\) FILTER \(WHERE parser_version=\$1 AND parse_status <> 'complete'\s+AND NOT covered_by_issuer\)::int AS partial_count/.test(redemptionSync)
  && redemptionSync.includes("issue_type='document_cache_miss'"),
  '强赎质量门禁必须统计全局部分解析和文档失败，不能只看本批结果');
assert.ok(redemptionSync.includes('reconcileCallQuality') && redemptionSync.includes("q.issue_type='unmatched_security'"),
  '强赎质量问题在重放成功后必须幂等收敛历史遗留告警');
{
  const candidateQuery = (redemptionSync.match(/async function select_fundamental_convertible_bond_profiles[\s\S]*?\n\}/) || [''])[0];
  assert.ok(candidateQuery.includes('instrument_id') && candidateQuery.includes('bond_name'),
    '候选池查询必须带证券身份与债券简称，否则 pickInstrument 无从匹配');
  assert.ok(!/i\.status\s*=\s*'listed'/.test(candidateQuery),
    '候选池不能只放市转债：退市后的到期兑付公告必须仍能匹配到证券');
}
assert.ok(redemptionSync.includes('new_parser_lower_quality') && redemptionSync.includes('preserved_previous_fact'),
  '新版解析质量较低时必须保留旧有效事实并记录解析历史');
assert.ok(redemptionSync.includes("eventType === 'waive'") && redemptionSync.includes('announcementDate'),
  '锁定截止日只能归属于不强赎事件，公告日期必须支持缓存原始时间回放');
assert.ok(redemptionSync.includes('e.no_call_until <= e.decision_date'),
  '缓存重解析必须纳入截止日不晚于决策日的历史错误事实');
assert.ok(redemptionSync.includes("e.event_type IN ('waive','exercise') AND NOT (COALESCE(e.details"),
  '行使事件缺少决策日证据时必须进入缓存重解析队列');
assert.ok(redemptionSync.includes("substring(e.source_url from '/(20[0-9]{2}-[0-9]{2}-[0-9]{2})/')::date"),
  '缓存重解析必须纳入公告日与官方 PDF URL 日期不一致的历史错误事实');
assert.ok(migration.includes('152_convertible_bond_call_evidence_and_lock_state') && migration.includes('decision_date')
  && migration.includes('calendar_status'), '强赎迁移必须落库公告决策日、锁定依据和交易日历状态');
assert.ok(migration.includes('153_convertible_bond_call_pre_conversion_status')
  && migration.includes("THEN 'not_active'") && migration.includes("THEN 'incomplete'")
  && migration.includes('尚未进入转股期') && migration.includes('non_bond_finance_redemption'), '强赎最终视图必须区分转股期前与解析不完整公告');
assert.ok(redemptionService.includes('preConversion') && redemptionService.includes('conversion_start_date'), '强赎计算必须从转股期开始日计数');
assert.ok(redemptionSync.includes('现金管理') && redemptionSync.includes('赎回对象是理财产品'), '现金管理公告不得误识别为转债强赎事件');
assert.ok(analysis.includes('DATASET_INCOMPLETE') && analysis.includes('markStockDailyBackfillStale')
  && !analysis.includes('source.tushare, recentDays.length'), '正股补水失败必须标记分区过期，且不再传入多余 SQL 参数');
assert.ok(suspensionSync.includes('JOIN public.bond_unified u') && suspensionSync.includes("u.status='listed'"), '停牌覆盖目标必须按当前在市转债选择，不能依赖历史行情日');
// 2026-10-26：解析器版本升级必须能区分"兼容型（结果可直接沿用）"与"破坏型（历史必须回放）"。
// 否则一次空版本号变更就会让全库历史变成假缺口，把当日任务连同下游打板日历一起堵住。
assert.ok(redemptionSync.includes('PARSER_COMPATIBLE_VERSIONS') && redemptionSync.includes('compatible_parser_events'),
  '解析版本必须支持兼容声明，兼容版本不计入待回放');
assert.ok(/PARSER_COMPATIBLE_VERSIONS\s*=\s*\[[^\]]*'call-event-v3'/.test(redemptionSync),
  'call-event-v3 与 v4 解析逻辑一致，必须登记为兼容版本');
assert.ok(redemptionSync.includes("COALESCE(parser_version,'') <> ALL(") || redemptionSync.includes("<> ALL($2::text[])"),
  '待回放统计必须排除兼容版本，不能把历史全量误判为缺口');
// 必须回放的升级要有可执行入口：manualOnly 任务不能只靠"人工触发"四个字存在。
assert.ok(adminRoutes.includes('/jobs/convertible-bond-reparse') && adminRoutes.includes("enqueueManualJob('convertible_bond_announcement_reparse'"),
  '可转债旧公告重解析必须提供管理员手动入口（复用统一执行器）');
assert.ok(adminRoutes.includes("requirePermission('jobs.backfill')") || adminRoutes.includes("requireCapability('ops_manage')"), '重解析入口必须限任务回补/运维权限');
console.log('convertible bond redemption tests passed');

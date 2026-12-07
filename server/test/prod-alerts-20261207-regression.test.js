// 2026-12-07 生产后台告警根因回归测试：
// 1) 跨业务日历史告警归档支持波次二常规滚动 previous_trading_day targetTradeDate（不放宽人工补旧日与同日接管）；
// 2) PB 投影新股 list_date 从 NULL 补齐后清理上市日前脏月（含无估值行新股与上市当月精确重算）；
// 3) PB 投影对账告警绑定 dataset 作用域（pb_projection:<market>:<date>），未收口发 rejected+告警、
//    修复复验 0 差异发布 published/passed 并凭分区证据自动关闭。
//
// 运行：npm.cmd run test:file -- server/test/prod-alerts-20261207-regression.test.js
'use strict';

const assert = require('assert');
const { pool } = require('../db/connection');
const { initSchema } = require('../db/migrations');
const {
  sameSlotRecoveryScope,
  isRollingDailyTargetTradeDate,
  recoveryScopeFilter,
} = require('../services/jobRecoveryEvidence');
const jobAlertMailer = require('../services/jobAlertMailer');
const pbRepo = require('../repositories/pbProjectionRepository');
const pbSync = require('../services/pbProjectionSync');
const { DATASET_PARTITION_REGISTRY, resolveDatasetScope } = require('../services/datasetPartitionRegistry');
const { TOXIC_FIXTURES } = require('./helpers/regression-harness');

const TAG = 'PA261207_' + Date.now().toString(36).toUpperCase();
const HK_CODE = `${String(90000 + (process.pid % 8000)).padStart(5, '0')}.HK`;
const CN_CODE = `689${String(100 + (process.pid % 800))}.SH`;

const createdSlotIds = [];
const createdAlertIds = [];
const createdRunIds = [];
const createdInstrumentIds = [];
const createdPartitionKeys = [];
const TEST_BIZ_DATES = ['2099-05-05', '2099-05-06', '2099-05-07', '2099-05-08', '2099-05-09'];

async function cleanup() {
  if (createdAlertIds.length) {
    await pool.query('DELETE FROM ops.alert_notifications WHERE alert_id = ANY($1::bigint[])', [createdAlertIds]);
  }
  await pool.query("DELETE FROM ops.alert_notifications WHERE alert_key LIKE 'dataset:pb_projection:%' AND summary LIKE $1", [`%${TAG}%`]).catch(() => {});
  if (createdRunIds.length) {
    await pool.query('DELETE FROM public.job_runs WHERE id = ANY($1::bigint[])', [createdRunIds]);
  }
  if (createdSlotIds.length) {
    await pool.query('DELETE FROM ops.job_schedule_slots WHERE slot_id = ANY($1::bigint[])', [createdSlotIds]);
  }
  if (createdPartitionKeys.length) {
    await pool.query(
      `DELETE FROM ops.dataset_partitions WHERE dataset_code = ANY($1::text[]) AND partition_key = ANY($2::date[])`,
      [['bond_announcement_facts', 'bond_issuance_events', 'bond_redemption_events', 'bond_listing_liquidity', 'bond_analysis_inputs', 'ipo_history', 'arbitrage_cases', 'stock_cash_dividend_facts', 'stock_swap_settlements'], createdPartitionKeys],
    );
  }
  await pool.query("DELETE FROM ops.dataset_partitions WHERE dataset_code = 'pb_projection' AND partition_key = $1::date", [pbSync.todayShanghai()]);
  await pool.query("DELETE FROM ops.alert_notifications WHERE alert_key LIKE 'dataset:pb_projection:%' AND created_at >= now() - interval '10 minutes'");
  if (createdInstrumentIds.length) {
    await pool.query('DELETE FROM analytics.stock_daily_pb_picked WHERE instrument_id = ANY($1::bigint[])', [createdInstrumentIds]);
    await pool.query('DELETE FROM analytics.instrument_pb_monthly_summary WHERE instrument_id = ANY($1::bigint[])', [createdInstrumentIds]);
    await pool.query('DELETE FROM market.daily_valuations WHERE instrument_id = ANY($1::bigint[])', [createdInstrumentIds]);
    await pool.query('DELETE FROM core.instruments WHERE instrument_id = ANY($1::bigint[])', [createdInstrumentIds]);
  }
  await pool.query('DELETE FROM market.trade_calendar WHERE source_code = $1', [TAG]);
  await pool.query('DELETE FROM ops.sync_cursors WHERE scope_key LIKE $1', [`pb_projection:pending_full_rebuild:%`]);
}

async function seedExchangeSlot({ businessDate, scheduledFor, status, payload, dataAsOf = null }) {
  const { rows: [slot] } = await pool.query(`
    INSERT INTO ops.job_schedule_slots (job_code, scheduled_for, business_date, status, trigger_type, request_payload, data_as_of, result_summary)
    VALUES ('exchange_announcements_sync', $1::timestamptz, $2::date, $3, 'scheduled', $4::jsonb, $5::date, $6::jsonb)
    RETURNING *`,
  [
    scheduledFor,
    businessDate,
    status,
    JSON.stringify(payload),
    dataAsOf,
    JSON.stringify(status === 'succeeded'
      ? { ok: true, mode: payload.mode || 'core', status: 'succeeded', stageComplete: true, dataAsOf: dataAsOf || payload.targetTradeDate, targetTradeDate: payload.targetTradeDate }
      : { ok: false, mode: payload.mode || 'core', status: 'partial', stageComplete: false, error: 'bond_announcements incomplete' }),
  ]);
  createdSlotIds.push(Number(slot.slot_id));

  const { rows: [run] } = await pool.query(`
    INSERT INTO public.job_runs (job, status, started_at, finished_at, slot_id, attempt_no, trigger_type, result_json)
    VALUES ('exchange_announcements_sync', $1, $2::timestamptz, $2::timestamptz, $3, 1, 'scheduled', $4::jsonb)
    RETURNING id`,
  [
    status === 'succeeded' ? 'done' : 'failed',
    scheduledFor,
    slot.slot_id,
    JSON.stringify(status === 'succeeded'
      ? { ok: true, mode: payload.mode || 'core', status: 'succeeded', stageComplete: true, dataAsOf: dataAsOf || payload.targetTradeDate, targetTradeDate: payload.targetTradeDate }
      : { ok: false, mode: payload.mode || 'core', status: 'partial', stageComplete: false, error: 'bond_announcements incomplete' }),
  ]);
  createdRunIds.push(Number(run.id));
  return slot;
}

async function seedExchangePartitions(partitionDate) {
  createdPartitionKeys.push(partitionDate);
  const items = [
    ['bond_announcement_facts', 'CN'],
    ['bond_issuance_events', 'CN'],
    ['bond_redemption_events', 'CN'],
    ['bond_listing_liquidity', 'CN'],
    ['bond_analysis_inputs', 'CN'],
    ['ipo_history', 'GLOBAL'],
    ['arbitrage_cases', 'GLOBAL'],
    ['stock_cash_dividend_facts', 'GLOBAL'],
    ['stock_swap_settlements', 'GLOBAL'],
  ];
  for (const [datasetCode, scopeKey] of items) {
    await pool.query(`
      INSERT INTO ops.dataset_partitions (dataset_code, scope_key, partition_key, status, data_as_of, published_at, is_stale, row_count, diagnostics)
      VALUES ($1, $2, $3::date, 'published', $3::date, now(), false, 1, '{"query_status":"success","quality_status":"passed"}'::jsonb)
      ON CONFLICT (dataset_code, scope_key, partition_key) DO UPDATE SET
        status = 'published', is_stale = false, diagnostics = EXCLUDED.diagnostics`,
    [datasetCode, scopeKey, partitionDate]);
  }
}

async function testCrossDayRollingTargetTradeDate() {
  // 1) 纯语义与毒性日期边界检查（PG Date 跨 UTC 日界：2099-05-05 上海 = 2099-05-04T16:00:00Z）
  const pgBizDate = new Date('2099-05-04T16:00:00.000Z');
  const rollingDay1 = {
    job_code: 'exchange_announcements_sync',
    business_date: pgBizDate,
    request_payload: { mode: 'core', market: 'CN', freshnessGate: false, targetTradeDate: '2099-05-04' },
  };
  const rollingDay2 = {
    job_code: 'exchange_announcements_sync',
    business_date: new Date('2099-05-05T16:00:00.000Z'),
    request_payload: { mode: 'core', market: 'CN', freshnessGate: false, targetTradeDate: '2099-05-05' },
  };
  assert.strictEqual(isRollingDailyTargetTradeDate(rollingDay1), true, '常规波次二凌晨槽必须识别为滚动 targetTradeDate');
  assert.strictEqual(sameSlotRecoveryScope(rollingDay1, rollingDay2, { ignoreBusinessDate: false }), false,
    '同业务日恢复不得放宽 targetTradeDate');
  assert.strictEqual(sameSlotRecoveryScope(rollingDay1, rollingDay2, { ignoreBusinessDate: true }), true,
    '跨业务日历史归档对常规滚动 previous_trading_day 槽应允许不同日期的 targetTradeDate');

  // 2) 反例：人工补旧历史日（距 business_date > 20 天）绝不放宽
  const manualBackfill = {
    job_code: 'exchange_announcements_sync',
    business_date: pgBizDate,
    request_payload: { mode: 'core', market: 'CN', freshnessGate: false, targetTradeDate: '2098-01-10' },
  };
  assert.strictEqual(isRollingDailyTargetTradeDate(manualBackfill), false, '人工补旧日不得识别为常规滚动槽');
  assert.strictEqual(sameSlotRecoveryScope(manualBackfill, rollingDay2, { ignoreBusinessDate: true }), false,
    '常规日成功槽不得跨日关闭人工补旧日告警');
  assert.strictEqual(sameSlotRecoveryScope(rollingDay1, manualBackfill, { ignoreBusinessDate: true }), false,
    '人工补旧日成功槽不得跨日顶替常规日告警');

  // 3) 反例：未声明 targetTradeDate='previous_trading_day' 的模式（ipo_evening）与跨 UTC 毒性日期对象
  const ipoEvening = {
    job_code: 'exchange_announcements_sync',
    business_date: TOXIC_FIXTURES.PG_TIMESTAMPTZ_CROSS_UTC_DAY(),
    request_payload: { mode: 'ipo_evening', targetTradeDate: '2026-10-08' },
  };
  assert.strictEqual(isRollingDailyTargetTradeDate(ipoEvening), false, '未声明 previous_trading_day 的模式不得放宽');

  // 4) 反例：SQL 过滤器对非法毒性 targetTradeDate 不报错且能拦截
  const filter = recoveryScopeFilter(rollingDay1, 4, { ignoreRollingTargetTradeDate: true });
  assert.ok(filter.sql.includes("BETWEEN 1 AND 20"), '跨日滚动 SQL 过滤器必须在 SQL 层约束常规窗口');

  // 5) 真实 PostgreSQL 端到端验证（复现 #31395：12-01 阻塞 + 后续 3 个业务日各自 targetTradeDate 成功）
  const originalSlot = await seedExchangeSlot({
    businessDate: '2099-05-05',
    scheduledFor: '2099-05-05T01:45:00+08:00',
    status: 'blocked',
    payload: { mode: 'core', market: 'CN', freshnessGate: false, targetTradeDate: '2099-05-04' },
  });
  // 插入一条带畸形毒性 targetTradeDate 的无关成功槽，验证 SQL CASE 不会因 ::date 崩溃也不会误命中
  await seedExchangeSlot({
    businessDate: '2099-05-06',
    scheduledFor: '2099-05-06T01:30:00+08:00',
    status: 'succeeded',
    payload: { mode: 'core', market: 'CN', freshnessGate: false, targetTradeDate: 'not-a-valid-date' },
    dataAsOf: '2099-05-05',
  });
  // 插入一条人工补旧日槽（2098-01-10），验证不会混入常规跨日候选
  await seedExchangeSlot({
    businessDate: '2099-05-06',
    scheduledFor: '2099-05-06T01:40:00+08:00',
    status: 'succeeded',
    payload: { mode: 'core', market: 'CN', freshnessGate: false, targetTradeDate: '2098-01-10' },
    dataAsOf: '2098-01-10',
  });

  // 连续 3 个业务日（周三/周四/周五，各自上一交易日）成功并发布全部分区
  const s1 = await seedExchangeSlot({
    businessDate: '2099-05-06', scheduledFor: '2099-05-06T01:45:00+08:00', status: 'succeeded',
    payload: { mode: 'core', market: 'CN', freshnessGate: false, targetTradeDate: '2099-05-05' }, dataAsOf: '2099-05-05',
  });
  await seedExchangePartitions('2099-05-05');
  const s2 = await seedExchangeSlot({
    businessDate: '2099-05-07', scheduledFor: '2099-05-07T01:45:00+08:00', status: 'succeeded',
    payload: { mode: 'core', market: 'CN', freshnessGate: false, targetTradeDate: '2099-05-06' }, dataAsOf: '2099-05-06',
  });
  await seedExchangePartitions('2099-05-06');
  const s3 = await seedExchangeSlot({
    businessDate: '2099-05-08', scheduledFor: '2099-05-08T01:45:00+08:00', status: 'succeeded',
    payload: { mode: 'core', market: 'CN', freshnessGate: false, targetTradeDate: '2099-05-07' }, dataAsOf: '2099-05-07',
  });
  await seedExchangePartitions('2099-05-07');

  const alertObj = {
    alert_type: 'failure_warning',
    scope_type: 'slot',
    scope_key: String(originalSlot.slot_id),
    slot_id: originalSlot.slot_id,
    job_code: 'exchange_announcements_sync',
  };
  const autoRes = await jobAlertMailer.verifyAlertScope(alertObj, undefined, { historical: false });
  assert.strictEqual(autoRes.recovered, false, '运行时单槽检查（historical=false）不得跨日归档更早告警');

  const histRes = await jobAlertMailer.verifyAlertScope(alertObj, undefined, { historical: true });
  assert.strictEqual(histRes.recovered, true, '跨业务日连续 3 次常规滚动槽成功应通过历史归档核验');
  assert.strictEqual(histRes.evidence.mode, 'cross_day_job_successes');
  assert.strictEqual(histRes.evidence.verifications.length, 3);
  assert.deepStrictEqual(
    histRes.evidence.later.map(item => Number(item.slot_id)),
    [Number(s3.slot_id), Number(s2.slot_id), Number(s1.slot_id)],
    '跨日候选应精准命中 3 个常规滚动槽并按业务日降序排列',
  );

  // 负向验证：最新一天改为 failed 时必须拒绝归档
  await pool.query("UPDATE ops.job_schedule_slots SET status = 'failed' WHERE slot_id = $1", [s3.slot_id]);
  const failedLatest = await jobAlertMailer.verifyAlertScope(alertObj, undefined, { historical: true });
  assert.strictEqual(failedLatest.recovered, false, '最新业务日失败时不得跨日归档历史告警');

  // 负向验证：人工补旧日告警即使后续 3 个常规日槽全成功也不得关闭
  await pool.query("UPDATE ops.job_schedule_slots SET status = 'succeeded' WHERE slot_id = $1", [s3.slot_id]);
  const manualSlot = await seedExchangeSlot({
    businessDate: '2099-05-05',
    scheduledFor: '2099-05-05T02:00:00+08:00',
    status: 'failed',
    payload: { mode: 'core', market: 'CN', freshnessGate: false, targetTradeDate: '2098-01-10' },
  });
  const manualHist = await jobAlertMailer.verifyAlertScope({
    alert_type: 'failure', scope_type: 'slot', scope_key: String(manualSlot.slot_id),
    slot_id: manualSlot.slot_id, job_code: 'exchange_announcements_sync',
  }, undefined, { historical: true });
  assert.strictEqual(manualHist.recovered, false, '人工历史补数告警绝不能被后续常规日槽成功关闭');
}

async function testPbProjectionListDateAndAlertClosure() {
  assert.ok(DATASET_PARTITION_REGISTRY.pb_projection, 'pb_projection 必须已在 DATASET_PARTITION_REGISTRY 注册');
  assert.strictEqual(resolveDatasetScope('pb_projection', { market: 'HK' }), 'HK', 'pb_projection 必须按市场隔离 HK');
  assert.strictEqual(resolveDatasetScope('pb_projection', { market: 'CN' }), 'CN', 'pb_projection 必须按市场隔离 CN');

  // 1) 造 2026-09 ~ 2026-12 交易日历夹具（只补缺失日）
  for (const exchange of ['HKEX', 'SSE']) {
    await pool.query(`
      INSERT INTO market.trade_calendar (exchange, trade_date, is_open, source_code)
      SELECT $1, d::date, EXTRACT(ISODOW FROM d) < 6, $2
        FROM generate_series('2026-06-01'::date, '2026-12-31'::date, interval '1 day') d
      ON CONFLICT (exchange, trade_date) DO NOTHING`, [exchange, TAG]);
  }

  // 2) 模拟港股新股（0 行 daily_valuations，初始 list_date=NULL）与 A 股新股（上市后有 1 行估值，初始 list_date=NULL）
  const { rows: [hkInst] } = await pool.query(`
    INSERT INTO core.instruments (canonical_code, name, asset_class, market, exchange_code, currency_code, list_date, status)
    VALUES ($1, $2, 'stock', 'HK', 'HKEX', 'HKD', NULL, 'listed')
    RETURNING instrument_id`, [HK_CODE, `${TAG}_HK`]);
  const { rows: [cnInst] } = await pool.query(`
    INSERT INTO core.instruments (canonical_code, name, asset_class, market, exchange_code, currency_code, list_date, status)
    VALUES ($1, $2, 'stock', 'CN', 'SSE', 'CNY', NULL, 'listed')
    RETURNING instrument_id`, [CN_CODE, `${TAG}_CN`]);
  const hkId = Number(hkInst.instrument_id);
  const cnId = Number(cnInst.instrument_id);
  createdInstrumentIds.push(hkId, cnId);

  const months = pbRepo.monthsBetween('2026-06-01', '2026-12-31');
  for (const m of months) {
    await pbRepo.rebuildMonthlySummaryMonth({ market: 'HK', year: m.year, month: m.month, instrumentIds: [hkId] });
    await pbRepo.rebuildMonthlySummaryMonth({ market: 'CN', year: m.year, month: m.month, instrumentIds: [cnId] });
  }
  // 确认两只股在 list_date=NULL 期间已被写入上市前脏 listed_days > 0
  const beforeHk = await pool.query(
    `SELECT COUNT(*)::int AS cnt FROM analytics.instrument_pb_monthly_summary WHERE instrument_id = $1 AND listed_days > 0 AND (cal_year < 2026 OR cal_month < 12)`,
    [hkId],
  );
  assert.strictEqual(beforeHk.rows[0].cnt, 6, '复现前提：list_date=NULL 时 2026-06~11 共 6 个月应写出 listed_days > 0');

  // 3) 模拟上市后主档回填真实 list_date = 2026-12-04
  await pool.query("UPDATE core.instruments SET list_date = '2026-12-04'::date WHERE instrument_id = ANY($1::bigint[])", [[hkId, cnId]]);

  // 3a) 港股新股 0 行 daily_valuations 时调用 syncInstrumentChange 必须清理全部上市日前脏月并校正 12 月
  const hkSyncRes = await pbSync.syncInstrumentChange({ market: 'HK', instrumentIds: [hkId] });
  assert.strictEqual(hkSyncRes.ok, true);
  assert.strictEqual(hkSyncRes.preListingUpdated, 6, '无估值行新股调用 syncInstrumentChange 必须清零 6 个上市日前脏月');
  assert.strictEqual(hkSyncRes.listingMonthUpdated, 1, '上市当月 listed_days 必须精确重算');

  // 3b) A 股新股走 EOD 兜底入口 syncStaleListDateSummaries 同样应全部修齐
  const cnSyncRes = await pbSync.syncStaleListDateSummaries({ market: 'CN', instrumentIds: [cnId] });
  assert.strictEqual(cnSyncRes.ok, true);
  assert.strictEqual(cnSyncRes.preListingUpdated, 6, 'EOD 兜底同步必须清零 A 股新股 6 个上市日前脏月');
  assert.strictEqual(cnSyncRes.listingMonthUpdated, 1, 'EOD 兜底同步必须精确重算上市当月');

  // 核对修复后与 raw 口径 100% 零差异（跨 HK 与 CN）
  for (const [market, id] of [['HK', hkId], ['CN', cnId]]) {
    const raw = await pbRepo.loadRawMonthlyAggregates({ market, months, instrumentIds: [id] });
    const proj = await pbRepo.loadProjectedMonthlyRows({ market, months, instrumentIds: [id] });
    assert.strictEqual(raw.length, proj.length);
    for (let i = 0; i < raw.length; i += 1) {
      assert.strictEqual(Number(proj[i].listed_days), Number(raw[i].listed_days),
        `${market} ${raw[i].cal_year}-${raw[i].cal_month} listed_days 必须与原始口径完全一致`);
    }
  }

  // 4) 对账告警 dataset 作用域闭环验证（在隔离库上临时模拟生产告警开关，确保真实写入与关闭闭环）
  const prevEnv = process.env.NODE_ENV;
  const prevAlertTo = process.env.ALERT_EMAIL_TO;
  // 先为 HK 写入初始化游标确保 reconcile 不因未初始化跳过
  await pbRepo.writeSyncCursor({ scopeKey: 'pb_projection:HK', datasetCode: 'pb_projection', lastSuccessDate: '2026-12-04' });
  const testMonths = pbRepo.monthsBetween('2026-06-01', '2026-12-31');
  try {
    process.env.NODE_ENV = 'production';
    process.env.ALERT_EMAIL_TO = '';

    // 4a) 篡改 1 个月（<= 上限 6 个月）：自愈修复 + 当场复验 0 差异 → 发布 published/passed，不发残留告警
    await pool.query(
      `UPDATE analytics.instrument_pb_monthly_summary SET listed_days = 99 WHERE instrument_id = $1 AND cal_year = 2026 AND cal_month = 11`,
      [hkId],
    );
    const healed = await pbSync.reconcilePbProjectionSample({
      markets: ['HK'], force: true, instrumentIds: [hkId],
      latestMonth: { year: 2026, month: 11 }, monthList: testMonths,
    });
    assert.strictEqual(healed.markets.HK.postRepairDiffCount, 0, '单月可自愈差异修复后复验必须归零');
    assert.strictEqual(healed.markets.HK.unresolved, false, '当场自愈复验通过不得标记未收口');
    const healedPart = await pool.query(
      `SELECT status, is_stale, diagnostics FROM ops.dataset_partitions WHERE dataset_code = 'pb_projection' AND scope_key = 'HK' AND partition_key = $1::date`,
      [healed.at],
    );
    assert.strictEqual(healedPart.rows[0]?.status, 'published', '自愈复验通过必须发布 published 分区');
    assert.strictEqual(healedPart.rows[0]?.diagnostics?.quality_status, 'passed');

    // 4b) 篡改 7 个月（> 上限 6 个月，触发 pendingFullRebuild）：发布 rejected 分区 + 发 dataset 作用域告警
    await pool.query(
      `UPDATE analytics.instrument_pb_monthly_summary SET listed_days = 88 WHERE instrument_id = $1 AND cal_year = 2026 AND cal_month BETWEEN 6 AND 12`,
      [hkId],
    );
    const failed = await pbSync.reconcilePbProjectionSample({
      markets: ['HK'], force: true, instrumentIds: [hkId],
      latestMonth: { year: 2026, month: 11 }, monthList: testMonths,
    });
    assert.strictEqual(failed.markets.HK.pendingFullRebuild, true);
    assert.strictEqual(failed.markets.HK.unresolved, true);
    const expectedScopeKey = `pb_projection:HK:${failed.at}`;
    const { rows: alertRows } = await pool.query(
      `SELECT * FROM ops.alert_notifications WHERE scope_type = 'dataset' AND scope_key = $1 ORDER BY alert_id DESC LIMIT 1`,
      [expectedScopeKey],
    );
    assert.strictEqual(alertRows.length, 1, '未收口差异必须产出绑定 scope_type=dataset 的告警');
    createdAlertIds.push(Number(alertRows[0].alert_id));
    assert.strictEqual(alertRows[0].alert_type, 'data_quality');

    const beforeVerify = await jobAlertMailer.verifyAlertScope(alertRows[0]);
    assert.strictEqual(beforeVerify.recovered, false, '分区仍为 rejected/failed 时告警不得判为已恢复');
    assert.strictEqual(beforeVerify.reason, 'dataset_not_published_or_quality_failed');

    // 4c) 修复全部脏月后再次对账（diff=0）→ 发布 published/passed 分区 → 钩子按真实分区证据自动关闭告警
    await pbSync.syncStaleListDateSummaries({ market: 'HK', instrumentIds: [hkId] });
    const recovered = await pbSync.reconcilePbProjectionSample({
      markets: ['HK'], force: true, instrumentIds: [hkId],
      latestMonth: { year: 2026, month: 11 }, monthList: testMonths,
    });
    assert.strictEqual(recovered.markets.HK.diffCount, 0, '修复后再次对账必须 diff=0');
    const afterVerify = await jobAlertMailer.verifyAlertScope(alertRows[0]);
    assert.strictEqual(afterVerify.recovered, true, '分区发布 published/passed 后必须通过数据集恢复核验');
    const { rows: [closedAlert] } = await pool.query(
      `SELECT status, resolved_at FROM ops.alert_notifications WHERE alert_id = $1`,
      [alertRows[0].alert_id],
    );
    assert.strictEqual(closedAlert.status, 'resolved', '发布 passed 分区后告警必须被钩子自动关闭');
    assert.ok(closedAlert.resolved_at, '自动关闭必须写入 resolved_at');
  } finally {
    process.env.NODE_ENV = prevEnv;
    if (prevAlertTo === undefined) delete process.env.ALERT_EMAIL_TO;
    else process.env.ALERT_EMAIL_TO = prevAlertTo;
  }
}

async function main() {
  await initSchema();
  await cleanup();
  await testCrossDayRollingTargetTradeDate();
  await testPbProjectionListDateAndAlertClosure();
  console.log('prod-alerts-20261207-regression: cross-day rolling targetTradeDate + PB list_date pre-listing repair + dataset-scoped alert closure all passed');
}

main()
  .then(async () => { await cleanup(); })
  .catch(async error => {
    console.error(error);
    try { await cleanup(); } catch (cleanupError) { console.error('清理失败：', cleanupError.message); }
    process.exitCode = 1;
  })
  .finally(async () => { await pool.end().catch(() => {}); });

'use strict';

// 2027-01-01 PB 投影告警回归：新股历史空月汇总必须能生成，
// 对账缺行改为「按证券×月份定向补齐」，不再是整库全量重建的前置条件。
const assert = require('assert');
const { pool } = require('../db/connection');
const pbRepo = require('../repositories/pbProjectionRepository');
const sync = require('../services/pbProjectionSync');

const MARKET = 'CN';
const CODE = '93' + String(Date.now() % 10000).padStart(4, '0') + '.SH';
const CODE_REPLAY = '92' + String((Date.now() + 7) % 10000).padStart(4, '0') + '.SH';
const TEST_TAG = 'PB_EMPTY_' + Date.now().toString(36).toUpperCase();

async function cleanup(instrumentId) {
  if (!instrumentId) return;
  await pool.query('DELETE FROM market.daily_valuations WHERE instrument_id = $1', [instrumentId]);
  await pool.query('DELETE FROM analytics.instrument_pb_monthly_summary WHERE instrument_id = $1', [instrumentId]);
  await pool.query('DELETE FROM analytics.stock_daily_pb_picked WHERE instrument_id = ANY($1::bigint[])', [[instrumentId]]);
  await pool.query('DELETE FROM core.company_instruments WHERE instrument_id = $1', [instrumentId]);
  await pool.query('DELETE FROM core.instruments WHERE instrument_id = $1', [instrumentId]);
}

async function main() {
  let instrumentId = null;
  let replayId = null;
  try {
    const { rows } = await pool.query(`
      INSERT INTO core.instruments (canonical_code, name, asset_class, market, exchange_code, currency_code, list_date, status)
      VALUES ($1, $2, 'stock', 'CN', 'SSE', 'CNY', DATE '2026-12-30', 'listed')
      RETURNING instrument_id`, [CODE, TEST_TAG + CODE]);
    instrumentId = Number(rows[0].instrument_id);
    assert.ok(instrumentId > 0, '测试证券必须入库');

    // CI 空库没有任何 CN 估值行，latestCompleteMonth 返回 null 会算不出窗口；
    // 这里用该测试证券自己的一行估值把「最新完整月」定下来，测完由 cleanup 删除。
    const seededValuation = await pool.query(`
      INSERT INTO market.daily_valuations (instrument_id, trade_date, source_id, pb)
      SELECT $1, DATE '2026-11-30', ds.source_id, 1.0
        FROM ops.data_sources ds WHERE ds.source_code = 'tushare' LIMIT 1
      RETURNING trade_date`, [instrumentId]);
    assert.strictEqual(seededValuation.rowCount, 1, '估值种行必须写入（CI 空库需要可计算的最新完整月）');

    // 日终兜底入口：近期上市的新股必须被识别（否则日终同步后仍会缺 119 个月）
    const recent = await pbRepo.listRecentlyListedInstruments({ market: MARKET, days: 180 });
    assert.ok(recent.includes(instrumentId), '近期上市的新股必须进入日终兜底清单');

    // 新股尚无任何估值数据时，也要按对账窗口补齐历史空月汇总
    const filled = await sync.ensureInstrumentMonthlyCoverage({ market: MARKET, instrumentIds: [instrumentId] });
    assert.strictEqual(filled.ok, true);
    assert.ok(Number(filled.months) > 0, '必须生成缺失月份');
    assert.ok(Number(filled.rows) > 0, '必须实际写入空月汇总');

    const summaryRows = await pool.query(
      'SELECT COUNT(*)::int AS n FROM analytics.instrument_pb_monthly_summary WHERE instrument_id = $1', [instrumentId]);
    assert.ok(Number(summaryRows.rows[0].n) > 0, '空月汇总必须落库');
    const listedRow = await pool.query(`
      SELECT listed_days FROM analytics.instrument_pb_monthly_summary
       WHERE instrument_id = $1 AND cal_year = 2020 AND cal_month = 1`, [instrumentId]);
    assert.strictEqual(Number((listedRow.rows[0] || {}).listed_days || 0), 0, '上市前月份 listed_days 必须为 0');

    // 幂等：再跑一次不再产生缺失月份
    const again = await sync.ensureInstrumentMonthlyCoverage({ market: MARKET, instrumentIds: [instrumentId] });
    assert.strictEqual(Number(again.months || 0), 0, '已有汇总的月份不得重复补齐');

    // 定向补齐：删掉 3 个月后，只按这只证券的月份补回
    const victim = await pool.query(`
      SELECT cal_year, cal_month FROM analytics.instrument_pb_monthly_summary
       WHERE instrument_id = $1 ORDER BY cal_year, cal_month LIMIT 3`, [instrumentId]);
    assert.strictEqual(victim.rows.length, 3);
    for (const row of victim.rows) {
      await pool.query(
        'DELETE FROM analytics.instrument_pb_monthly_summary WHERE instrument_id = $1 AND cal_year = $2 AND cal_month = $3',
        [instrumentId, row.cal_year, row.cal_month]);
    }
    const missingByMonth = new Map();
    for (const row of victim.rows) {
      const ym = `${row.cal_year}-${String(row.cal_month).padStart(2, '0')}`;
      missingByMonth.set(ym, new Set([instrumentId]));
    }
    const repaired = await sync.repairMissingSummaryRows({ market: MARKET, missingByMonth, sleepMs: 0 });
    assert.ok(repaired >= 0, '定向补齐必须可执行');
    const missingLeft = await pbRepo.listMissingMonthlySummaryMonths({
      market: MARKET,
      months: victim.rows.map(row => ({ year: row.cal_year, month: row.cal_month })),
      instrumentIds: [instrumentId],
    });
    assert.strictEqual(missingLeft.length, 0, '定向补齐后缺行必须归零');

    // A-08：近期上市判定必须按任务业务日（回放历史日）而不是系统当天；
    // 2017-09-15 上市的新股在 2017-09-29 日终必须被识别并补齐近 120 个月。
    const replayRows = await pool.query(`
      INSERT INTO core.instruments (canonical_code, name, asset_class, market, exchange_code, currency_code, list_date, status)
      VALUES ($1, $2, 'stock', 'CN', 'SSE', 'CNY', DATE '2017-09-15', 'listed')
      RETURNING instrument_id`, [CODE_REPLAY, TEST_TAG + CODE_REPLAY]);
    replayId = Number(replayRows.rows[0].instrument_id);
    assert.ok(replayId > 0, '回放用 2017 新股必须入库');

    const atReplayDay = await pbRepo.listRecentlyListedInstruments({ market: MARKET, days: 180, asOfDate: '2017-09-29' });
    assert.ok(atReplayDay.includes(replayId), '按业务日 2017-09-29 回放时必须识别 2017-09-15 上市的新股');
    const atToday = await pbRepo.listRecentlyListedInstruments({ market: MARKET, days: 180 });
    assert.strictEqual(atToday.includes(replayId), false, '按系统当天判断不得把 2017 年上市纳入近期新股');

    const originList = pbRepo.listRecentlyListedInstruments;
    const seenQueries = [];
    pbRepo.listRecentlyListedInstruments = async (options) => { seenQueries.push(options); return [replayId]; };
    try {
      const replay = await sync.ensureRecentListedCoverage({ market: MARKET, asOfDate: '2017-09-29' });
      assert.strictEqual(replay.ok, true);
      assert.strictEqual(replay.asOfDate, '2017-09-29', '日终补月入口必须按业务日判定近期上市');
      assert.strictEqual(seenQueries[0] && seenQueries[0].asOfDate, '2017-09-29', '近期上市查询必须收到业务日');
      assert.ok(Number(replay.months) > 0, '2017 新股回放必须补齐历史空月');
      const replaySummary = await pool.query(
        'SELECT COUNT(*)::int AS n FROM analytics.instrument_pb_monthly_summary WHERE instrument_id = $1', [replayId]);
      assert.ok(Number(replaySummary.rows[0].n) >= 119, '回放后该股应覆盖近 120 个月而不是只剩 1 个月');
      // A-22：回放窗口必须按业务日（2017-09-29 → 截止 2017-09）定界，
      // 不能拿库里最新的 2026 年行情月份兜底（那会补成 2016-12～2026-11，原 2007-10～2017-09 仍缺 110 月）。
      const range = await pool.query(`
        SELECT MIN(cal_year * 100 + cal_month)::int AS lo,
               MAX(cal_year * 100 + cal_month)::int AS hi,
               COUNT(*)::int AS n
          FROM analytics.instrument_pb_monthly_summary
         WHERE instrument_id = $1`, [replayId]);
      assert.strictEqual(range.rows[0].hi, 201709, '回放 2017-09-29 的补齐窗口上界必须是 2017-09');
      assert.strictEqual(range.rows[0].lo, 200710, '回放 2017-09-29 的补齐窗口下界必须是 2007-10（近 120 个月）');
      assert.strictEqual(range.rows[0].n, 120, '回放窗口必须逐月补齐 120 个月');
      const outOfWindow = await pool.query(`
        SELECT COUNT(*)::int AS n FROM analytics.instrument_pb_monthly_summary
         WHERE instrument_id = $1 AND (cal_year * 100 + cal_month) > 201709`, [replayId]);
      assert.strictEqual(outOfWindow.rows[0].n, 0, '回放不得写入业务日之后的月份（例如 2026 年的行情月）');
    } finally {
      pbRepo.listRecentlyListedInstruments = originList;
    }
  } finally {
    await cleanup(replayId).catch(() => {});
    await cleanup(instrumentId).catch(() => {});
  }
  console.log('OK pb-projection-missing-rows-20270101.test.js (all assertions passed)');
}

main().catch((err) => { console.error(err); process.exit(1); });

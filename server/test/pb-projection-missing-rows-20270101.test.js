'use strict';

// 2027-01-01 PB 投影告警回归：新股历史空月汇总必须能生成，
// 对账缺行改为「按证券×月份定向补齐」，不再是整库全量重建的前置条件。
const assert = require('assert');
const { pool } = require('../db/connection');
const pbRepo = require('../repositories/pbProjectionRepository');
const sync = require('../services/pbProjectionSync');

const MARKET = 'CN';
const CODE = '93' + String(Date.now() % 10000).padStart(4, '0') + '.SH';
const TEST_TAG = 'PB_EMPTY_' + Date.now().toString(36).toUpperCase();

async function cleanup(instrumentId) {
  if (!instrumentId) return;
  await pool.query('DELETE FROM analytics.instrument_pb_monthly_summary WHERE instrument_id = $1', [instrumentId]);
  await pool.query('DELETE FROM analytics.stock_daily_pb_picked WHERE instrument_id = ANY($1::bigint[])', [[instrumentId]]);
  await pool.query('DELETE FROM core.company_instruments WHERE instrument_id = $1', [instrumentId]);
  await pool.query('DELETE FROM core.instruments WHERE instrument_id = $1', [instrumentId]);
}

async function main() {
  let instrumentId = null;
  try {
    const { rows } = await pool.query(`
      INSERT INTO core.instruments (canonical_code, name, asset_class, market, exchange_code, currency_code, list_date, status)
      VALUES ($1, $2, 'stock', 'CN', 'SSE', 'CNY', DATE '2026-12-30', 'listed')
      RETURNING instrument_id`, [CODE, TEST_TAG + CODE]);
    instrumentId = Number(rows[0].instrument_id);
    assert.ok(instrumentId > 0, '测试证券必须入库');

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
  } finally {
    await cleanup(instrumentId).catch(() => {});
  }
  console.log('OK pb-projection-missing-rows-20270101.test.js (all assertions passed)');
}

main().catch((err) => { console.error(err); process.exit(1); });

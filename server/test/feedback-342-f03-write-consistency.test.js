// 反馈 F-03 回归：合并后的行情必须真正写入数据库；代码大小写、未映射与无效行都要留痕，不能静默丢失。
'use strict';
const assert = require('assert');
const { Client } = require('pg');
const { testDatabaseConfig } = require('./lib/testDatabase');
const core = require('../services/convertibleBondAnalysisCore');
const store = require('../services/convertibleBondAnalysisStore');

let checks = 0;
const ok = (condition, message) => { assert.ok(condition, message); checks += 1; };
const eq = (actual, expected, message) => { assert.strictEqual(actual, expected, message); checks += 1; };

const DAY = '2099-08-03';
const OTHER_DAY = '2099-08-02';

async function main() {
  const client = new Client({ ...testDatabaseConfig(), connectionTimeoutMillis: 10000 });
  await client.connect();
  let inTx = false;
  try {
    await client.query('BEGIN');
    inTx = true;
    const source = await client.query("SELECT source_id FROM ops.data_sources WHERE source_code='tushare'");
    const tushare = source.rows[0].source_id;
    const official = (await client.query("SELECT source_id FROM ops.data_sources WHERE source_code='lixinger_official'")).rows[0].source_id;

    const inserted = [];
    for (const code of ['990401.SH', '990402.SH', '990403.SH']) {
      const row = await client.query(
        `INSERT INTO core.instruments(canonical_code,name,asset_class,market,exchange_code,currency_code,list_date,raw_data)
         VALUES($1,$2,'stock','CN','SSE','CNY',DATE '2015-01-05','{}'::jsonb) RETURNING instrument_id`,
        [code, `F03夹具${code}`]);
      inserted.push({ code, id: Number(row.rows[0].instrument_id) });
    }
    const map = new Map(inserted.map(item => [item.code, item.id]));
    // 主档映射键故意混入小写与空白：写入时也必须能识别。
    map.set(' 990403.SH ', map.get('990403.SH'));
    map.delete('990403.SH');

    // 1) 合并：需求来源（小写代码 + 官方源）优先，全市场行补齐其余，代码统一大写。
    const merged = core.mergeStockDailyRows(
      [{ ts_code: ' 990401.sh ', trade_date: DAY, close: 11.5, source_code: 'lixinger_official' }],
      [
        { ts_code: '990401.SH', trade_date: DAY, close: 1.5, source_code: 'tushare' }, // 不得覆盖需求来源
        { ts_code: '990402.SH', trade_date: DAY, close: 22.5, source_code: 'tushare' },
        { ts_code: '990403.SH', trade_date: DAY, close: 33.5, source_code: 'tushare' },
        { ts_code: '999999.SH', trade_date: DAY, close: 44.5, source_code: 'tushare' }, // 没有主档映射
      ]);
    eq(merged.rows.length, 4, '合并后应为 4 只证券（其中 1 只无主档映射）');
    ok(merged.rows.every(row => row.ts_code === row.ts_code.trim().toUpperCase()), '合并输出必须统一大写去空白代码');
    eq(merged.rows.find(row => row.ts_code === '990401.SH').source_code, 'lixinger_official', '需求集合来源优先不得被全市场行覆盖');

    // 2) 写入：未映射、错日期、无效价格必须计数并留痕；实际落库数必须与返回统计一致。
    const rows = merged.rows.concat([
      { ts_code: '990402.SH', trade_date: OTHER_DAY, close: 20, source_code: 'tushare' }, // 目标日之外
      { ts_code: '990403.SH', trade_date: DAY, close: -1, source_code: 'tushare' }, // 非法价格
    ]);
    const part = await store.saveFullStockMarketPartition(client, map, rows, [], tushare, [], { expectedTradeDate: DAY });
    eq(part.bars, 3, '实际写入应为 3 只有主档映射且合法的当日行情');
    eq(part.skipped.bars.unmapped, 1, '无主档映射的 1 只必须记入未映射');
    eq(part.unmappedCodes.bars[0], '999999.SH', '未映射代码必须留痕');
    eq(part.skipped.bars.invalidDate, 1, '非目标交易日的行必须记入日期不符');
    eq(part.skipped.bars.invalidValue, 1, '非法价格行必须记入无效数值');
    eq(new Set(part.persistedInstrumentIds).size, 3, '返回的已落库证券数必须与实际写入一致');

    const written = await client.query(
      `SELECT instrument_id, close, source_id FROM market.daily_bars
        WHERE trade_date = $1::date AND instrument_id = ANY($2::bigint[])`,
      [DAY, inserted.map(item => item.id)]);
    eq(written.rows.length, 3, '真实数据库里必须有 3 只证券的行情（合并成功不等于写入成功）');
    ok(written.rows.every(row => row.source_id === tushare), '全市场补齐行必须来自本次写入来源');

    // 3) 第二轮 F-03：需求来源的坏行（错日期 / 零价格）不得挤掉全市场来源的有效行情。
    const badDemand = core.mergeStockDailyRows(
      [{ ts_code: '990401.SH', trade_date: OTHER_DAY, close: 11.5, source_code: 'lixinger_official' }],
      [{ ts_code: '990401.SH', trade_date: DAY, close: 12.5, source_code: 'tushare' }],
      { expectedTradeDate: DAY });
    eq(badDemand.rows.length, 1, '需求行日期错误时全市场有效行必须进入合并结果');
    eq(badDemand.rows[0].close, 12.5, '有效全市场行的价格必须保留');
    eq(badDemand.invalidCount, 1, '被丢弃的坏需求行必须计数');
    const zeroDemand = core.mergeStockDailyRows(
      [{ ts_code: '990402.SH', trade_date: DAY, close: 0, source_code: 'lixinger_official' }],
      [{ ts_code: '990402.SH', trade_date: DAY, close: 22.5, source_code: 'tushare' }],
      { expectedTradeDate: DAY });
    eq(zeroDemand.rows.length, 1, '需求行零价格时全市场有效行必须进入合并结果');
    eq(zeroDemand.rows[0].close, 22.5, '有效备源价格必须保留');
    const zeroWrite = await store.saveFullStockMarketPartition(
      client, map, zeroDemand.rows, [], tushare, [], { expectedTradeDate: DAY });
    eq(zeroWrite.bars, 1, '坏需求行不得导致落库 0 行');

    // 4) 第二轮 F-03：非法估值必须计入 skipped.valuations，不能静默丢弃。
    const badValuation = await store.saveFullStockMarketPartition(client, map, [], [
      { ts_code: '990401.SH', trade_date: DAY, pb: 'not-a-number', total_mv: 1000 },
      { ts_code: '990402.SH', trade_date: DAY, pb: 1.2, total_mv: -5 },
      { ts_code: '990403.SH', trade_date: DAY, pb: null, pe: null, total_mv: null },
    ], tushare, [], { expectedTradeDate: DAY });
    eq(badValuation.valuations, 0, '三条非法估值都不应落库');
    eq(badValuation.skipped.valuations.invalidValue, 3, '非法估值必须全部计入 skipped.valuations.invalidValue');

    // 5) 第二轮 F-03：采集完成度与选股就绪使用同一缺口比例（不能用 Math.ceil 放行 4 只缺 1 只）。
    ok(core.isStockDailyCollectionComplete({ rosterCount: 4, suspendedMissingCount: 0, unexplainedMissingCount: 1 }) === false,
      '4 只缺 1 只（25%）不得判为采集完成');
    ok(core.isStockDailyCollectionComplete({ rosterCount: 4, suspendedMissingCount: 1, unexplainedMissingCount: 0 }) === true,
      '停牌豁免后无未解释缺口才算完成');
    ok(core.isStockDailyCollectionComplete({ rosterCount: 100, suspendedMissingCount: 0, unexplainedMissingCount: 5 }) === true,
      '缺口比例恰为 5% 允许完成');
    ok(core.isStockDailyCollectionComplete({ rosterCount: 100, suspendedMissingCount: 0, unexplainedMissingCount: 6 }) === false,
      '缺口比例超过 5% 必须判为未完成');
    ok(core.isStockDailyCollectionComplete({ rosterCount: 4, unexplainedMissingCount: null }) === false,
      '覆盖查询失败（缺口未知）必须 fail-closed 判为未完成');
    ok(core.isStockDailyCollectionComplete({ rosterCount: 0, persistedCount: 10 }) === true,
      '名单为空但确实落库了有效行情时才算完成');

    // 6) 第三轮 F-03：布尔值/数组价格与带后缀日期必须按严格口径拒绝，不得挤掉有效备源。
    const boolPrice = core.mergeStockDailyRows(
      [{ ts_code: '990401.SH', trade_date: DAY, close: true, source_code: 'lixinger_official' }],
      [{ ts_code: '990401.SH', trade_date: DAY, close: 12.5, source_code: 'tushare' }], { expectedTradeDate: DAY });
    eq(boolPrice.rows.length, 1, '布尔值价格属于无效行，不得占名额挤掉有效备源');
    eq(boolPrice.rows[0].close, 12.5, '布尔值价格无效时有效备源必须胜出');
    const arrayPrice = core.mergeStockDailyRows(
      [{ ts_code: '990402.SH', trade_date: DAY, close: [13], source_code: 'lixinger_official' }],
      [{ ts_code: '990402.SH', trade_date: DAY, close: 12.5, source_code: 'tushare' }], { expectedTradeDate: DAY });
    eq(arrayPrice.rows.length, 1, '数组价格属于无效行，不得挤掉有效备源');
    eq(arrayPrice.rows[0].close, 12.5, '数组价格无效时有效备源必须胜出');
    const suffixDate = core.mergeStockDailyRows(
      [{ ts_code: '990403.SH', trade_date: '2099-08-03wrong', close: 14, source_code: 'lixinger_official' }],
      [{ ts_code: '990403.SH', trade_date: DAY, close: 12.5, source_code: 'tushare' }], { expectedTradeDate: DAY });
    eq(suffixDate.rows.length, 1, '带错误后缀的日期不得被截成合法日期');
    eq(suffixDate.rows[0].close, 12.5, '带错误后缀日期的坏行不得挤掉有效备源');
    const suffixWrite = await store.saveFullStockMarketPartition(client, map, suffixDate.rows, [], tushare, [], { expectedTradeDate: DAY });
    eq(suffixWrite.bars, 1, '带错误后缀日期的坏行不得被写入');
    const persistedBackup = await client.query(
      `SELECT close FROM market.daily_bars WHERE trade_date=$1::date AND instrument_id=$2`,
      [DAY, inserted.find(item => item.code === '990403.SH').id]);
    eq(Number(persistedBackup.rows[0] && persistedBackup.rows[0].close), 12.5, '落库价格必须是有效备源 12.5');
    const directSuffix = await store.saveFullStockMarketPartition(client, map, [
      { ts_code: '990403.SH', trade_date: '2099-08-03wrong', close: 14, source_code: 'lixinger_official' },
    ], [], tushare, [], { expectedTradeDate: DAY });
    eq(directSuffix.bars, 0, '写入函数本身也必须拒绝带后缀日期');
    ok(directSuffix.skipped.bars.invalidDate >= 1, '带后缀日期必须计入日期不符');
  } finally {
    if (inTx) await client.query('ROLLBACK').catch(() => {});
    await client.end().catch(() => {});
  }
  console.log(`OK feedback-342-f03-write-consistency: ${checks} 项行情合并与落库一致性通过`);
}

main().then(() => process.exit(0)).catch((error) => {
  console.error(error && (error.stack || error.message));
  process.exit(1);
});

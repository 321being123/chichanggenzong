'use strict';
// 第一轮综合验收 F-02 回归：账户重读涨跌按各市场自身交易日历判断。
// 场景 1（真实路由）：内地休市（2026-09-25 中秋假期）、香港开市，持有港股 00700 的账户重读
//   /api/data/:name 必须返回该港股今日涨跌，不能再被单一 A 股交易日条件整体跳过。
// 场景 2（真实市场日历）：A 股开市+港股休市、A 股开市+香港日历缺失（unknown）、
//   内地休市+港股半日市，分别返回正确的市场开关。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const { testSession } = require('./helpers/session-subject');
const { pool } = require('../db/connection');
const { positionChangeMarketsForToday, holdingMarketOf } = require('../services/market');

const U = 'f02_cross_market_' + process.pid;
const A = '跨市场涨跌回归';
const RealDate = Date;
const fixedTime = '2026-09-25T10:30:00+08:00';

async function upsertCalendar(date, isOpen, official, sourceCode = 'test') {
  const payload = official ? JSON.stringify({ official_schedule: official }) : '{}';
  await pool.query(
    `INSERT INTO market.trade_calendar(exchange,trade_date,is_open,source_code,raw_payload)
     VALUES('HKEX',$1::date,$2,$3,$4::jsonb)
     ON CONFLICT(exchange,trade_date) DO UPDATE SET is_open=EXCLUDED.is_open,source_code=EXCLUDED.source_code,raw_payload=EXCLUDED.raw_payload`,
    [date, isOpen, sourceCode, payload]);
}

async function run() {
  const savedCalendar = (await pool.query(
    "SELECT trade_date::text AS trade_date, is_open, source_code, raw_payload FROM market.trade_calendar WHERE exchange='HKEX' AND trade_date IN ('2026-08-03','2026-09-18','2026-09-25','2026-10-02')")).rows;
  const savedFx = (await pool.query(
    "SELECT rate_date::text AS rate_date, source_id, rate FROM market.fx_rates WHERE base_currency='HKD' AND quote_currency='CNY' AND rate_date='2026-09-25'")).rows;
  const existingInstrument = (await pool.query("SELECT instrument_id FROM core.instruments WHERE canonical_code='00700.HK'")).rows[0];
  const savedCache = (await pool.query("SELECT * FROM market_quote_cache WHERE symbol='hk00700'")).rows;
  let server;
  try {
    global.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [fixedTime])); }
      static now() { return RealDate.parse(fixedTime); }
    };
    assert.equal(typeof positionChangeMarketsForToday, 'function');

    // 交易日历夹具：2026-09-25 A 股休市（holidays.json）、香港全日开市
    await upsertCalendar('2026-09-25', true, { is_open: true, session_type: 'full_day', close_time: '16:10' });
    assert.deepStrictEqual(await positionChangeMarketsForToday('2026-09-25', new Date()),
      { CN: false, HK: true }, '内地休市、香港开市必须放行港股');
    await upsertCalendar('2026-10-02', true, { is_open: true, session_type: 'half_day', close_time: '12:10' });
    assert.deepStrictEqual(await positionChangeMarketsForToday('2026-10-02', new Date()),
      { CN: false, HK: true }, '香港半日市按开市日处理');
    await upsertCalendar('2026-09-18', false, null);
    assert.deepStrictEqual(await positionChangeMarketsForToday('2026-09-18', new Date()),
      { CN: true, HK: false }, 'A 股开市、香港休市仅放行 A 股');
    // 删除某 A 股开市日的港股日历行，验证香港日历缺失（unknown）不当成开市
    const { isCnTradingDate } = require('../services/market');
    const unknownDate = '2026-08-03';
    assert.equal(isCnTradingDate(unknownDate), true, '2026-08-03 应为 A 股交易日');
    // CI 空库没有真实港股日历样本：测试自备该日开市行再删除，避免依赖业务库存量数据。
    await upsertCalendar(unknownDate, true, { is_open: true, session_type: 'full_day', close_time: '16:10' });
    const unknownRow = await pool.query("SELECT 1 FROM market.trade_calendar WHERE exchange='HKEX' AND trade_date=$1::date", [unknownDate]);
    assert.ok(unknownRow.rows.length, '测试应已准备 2026-08-03 港股日历行');
    await pool.query("DELETE FROM market.trade_calendar WHERE exchange='HKEX' AND trade_date=$1::date", [unknownDate]);
    assert.deepStrictEqual(await positionChangeMarketsForToday(unknownDate, new Date()),
      { CN: true, HK: false }, '香港交易日历缺失按未知处理，不得当成开市');

    assert.equal(holdingMarketOf({ code: '00700', market: '港股', subtype: '港股' }), 'HK');
    assert.equal(holdingMarketOf({ code: '600000', market: '沪市', subtype: '沪市' }), 'CN');
    assert.equal(holdingMarketOf({ code: '00700.HK', market: '' }), 'HK');

    // 主档、供应商映射与行情缓存（真实表；测试后恢复）
    const source = await pool.query("SELECT source_id FROM ops.data_sources WHERE lower(source_code)='tencent' LIMIT 1");
    if (!source.rows.length) throw new Error('缺少 tencent 数据源');
    const hkInst = await pool.query(
      `INSERT INTO core.instruments(canonical_code,name,asset_class,market,exchange_code,currency_code,status)
       VALUES('00700.HK','腾讯控股','stock','HK','HKEX','HKD','listed')
       ON CONFLICT(canonical_code) DO UPDATE SET name='腾讯控股', market='HK', exchange_code='HKEX'
       RETURNING instrument_id`);
    await pool.query(
      `INSERT INTO core.instrument_identifiers(instrument_id,source_id,identifier_type,identifier_value,valid_from)
       VALUES($1,$2,'quote_symbol','hk00700','0001-01-01')
       ON CONFLICT (source_id,identifier_type,identifier_value,valid_from) DO NOTHING`,
      [hkInst.rows[0].instrument_id, source.rows[0].source_id]);
    await pool.query('DELETE FROM market_quote_cache WHERE symbol=$1', ['hk00700']);
    await pool.query(
      `INSERT INTO market_quote_cache(symbol,source,code,market,name,price,change_pct,quote_time,fetched_at)
       VALUES('hk00700','tencent','00700','hk','腾讯控股',345,5,'2026-09-25T10:29:31+08:00','2026-09-25T10:30:00+08:00')`);
    const fxSource = await pool.query("SELECT source_id FROM ops.data_sources ORDER BY source_id LIMIT 1");
    await pool.query(
      `INSERT INTO market.fx_rates(base_currency,quote_currency,rate_date,source_id,rate,fetched_at)
       VALUES('HKD','CNY','2026-09-25',$1,0.9,'2026-09-25 10:30:00+08')
       ON CONFLICT (base_currency,quote_currency,rate_date) DO UPDATE SET source_id=EXCLUDED.source_id, rate=0.9, fetched_at=EXCLUDED.fetched_at`,
      [fxSource.rows[0].source_id]);

    await pool.query('DELETE FROM users WHERE username=$1', [U]);
    await pool.query(`INSERT INTO users(username,password,accounts,role,status) VALUES($1,'x',$2,'user','active')`, [U, JSON.stringify([A])]);
    const accountId = crypto.createHash('sha256').update(U + '\n' + A).digest('hex');
    await pool.query('DELETE FROM accounts WHERE username=$1', [U]);
    await pool.query(
      `INSERT INTO accounts(id,username,account_name,cash_base,hk_rate,version,updated_at)
       VALUES($1,$2,$3,0,0.9,0,'2026-09-25 10:30:00')`, [accountId, U, A]);
    await pool.query('DELETE FROM account_data WHERE username=$1', [U]);
    await pool.query(`INSERT INTO account_data(username,account_name,data,version) VALUES($1,$2,'{}',0)`, [U, A]);
    await pool.query('DELETE FROM positions WHERE username=$1', [U]);
    await pool.query(
      `INSERT INTO positions(id,username,account_name,code,name,quantity,price,cost,type,subtype,market)
       VALUES($1,$2,$3,'00700','腾讯控股',100,345,300,'股权','港股','港股')`, ['f02-pos', U, A]);

    const app = express();
    app.use(express.json());
    app.use(async (req, res, next) => { try { req.session = await testSession(U); next(); } catch (e) { next(e); } });
    app.use('/api', require('../routes/accounts'));
    server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = 'http://127.0.0.1:' + server.address().port;
    const response = await fetch(base + '/api/data/' + encodeURIComponent(A));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.changes && body.changes['00700'], 5, '内地休市、香港开市时账户重读必须带出港股今日涨跌');
    assert.equal(body.positions.find(p => p.code === '00700')?.price, 345, '持仓价格仍来自统一估值');

    console.log('PASS F-02 跨市场交易日：内地休市/港股开市放行港股涨跌，港股休市/半日市/未知日历按市场各自判断');
  } finally {
    global.Date = RealDate;
    if (server) await new Promise(resolve => server.close(resolve));
    await pool.query('DELETE FROM positions WHERE username=$1', [U]).catch(() => {});
    await pool.query('DELETE FROM account_data WHERE username=$1', [U]).catch(() => {});
    await pool.query('DELETE FROM accounts WHERE username=$1', [U]).catch(() => {});
    await pool.query('DELETE FROM users WHERE username=$1', [U]).catch(() => {});
    await pool.query('DELETE FROM market_quote_cache WHERE symbol=$1', ['hk00700']).catch(() => {});
    for (const row of savedCache) {
      await pool.query(
        `INSERT INTO market_quote_cache(symbol,source,code,market,name,price,change_pct,quote_time,fetched_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (symbol,source) DO NOTHING`,
        [row.symbol, row.source, row.code, row.market, row.name, row.price, row.change_pct, row.quote_time, row.fetched_at]).catch(() => {});
    }
    if (!existingInstrument) {
      await pool.query("DELETE FROM core.instrument_identifiers WHERE instrument_id=(SELECT instrument_id FROM core.instruments WHERE canonical_code='00700.HK')").catch(() => {});
      await pool.query("DELETE FROM core.instruments WHERE canonical_code='00700.HK'").catch(() => {});
    }
    await pool.query("DELETE FROM market.trade_calendar WHERE exchange='HKEX' AND trade_date IN ('2026-08-03','2026-09-18','2026-09-25','2026-10-02')").catch(() => {});
    for (const row of savedCalendar) {
      await pool.query(
        `INSERT INTO market.trade_calendar(exchange,trade_date,is_open,source_code,raw_payload)
         VALUES('HKEX',$1::date,$2,$3,$4::jsonb)
         ON CONFLICT(exchange,trade_date) DO NOTHING`,
        [row.trade_date, row.is_open, row.source_code, JSON.stringify(row.raw_payload)]).catch(() => {});
    }
    await pool.query("DELETE FROM market.fx_rates WHERE base_currency='HKD' AND quote_currency='CNY' AND rate_date='2026-09-25'").catch(() => {});
    for (const row of savedFx) {
      await pool.query(
        `INSERT INTO market.fx_rates(base_currency,quote_currency,rate_date,source_id,rate,fetched_at)
         VALUES('HKD','CNY',$1::date,$2,$3,now()) ON CONFLICT (base_currency,quote_currency,rate_date) DO NOTHING`,
        [row.rate_date, row.source_id, row.rate]).catch(() => {});
    }
    await pool.end();
  }
}

run().catch(err => { console.error(err); process.exitCode = 1; });

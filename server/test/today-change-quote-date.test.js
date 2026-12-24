'use strict';
// 第二轮验收 F-05 回归：昨日行情被重新抓取不得冒充今日涨跌。
// 1) 数据层 readRealtimeQuotes/readCachedRealtimeQuotes：每个报价标注 quoteDate 与 todayChange，
//    A 股/港股/基金/可转债按报价自身日期判断；昨日为 null，当日真实平盘保留 0；
// 2) 真实账户路由 /api/data/:name：内地休市+香港开市、2026-09-25 10:30，持有 00700，
//    缓存刚刷新但上游报价时间为 2026-09-24 16:09:31 时，腾讯/雪球/新浪三源均不返回今日涨跌，
//    持仓价仍按统一估值保留有效收盘价；当日真实平盘（0.00%）正常返回 0；
// 3) 批量行情入口 fetchQuotesByCodes 覆盖四类品种的今日涨跌日期校验。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const { testSession } = require('./helpers/session-subject');
const { pool } = require('../db/connection');
const { readRealtimeQuotes, readCachedRealtimeQuotes } = require('../dataAccess/marketDatasets');
const { fetchQuotesByCodes } = require('../services/market');

const DATE = '2026-09-25';
const fixedTime = '2026-09-25T10:30:00+08:00';
const RealDate = Date;
const U = 'f05_today_change_' + process.pid;
const A = '跨日涨跌回归';
const SYMBOLS = ['hk09988', 'sh603999', 'sh519999', 'sh118999'];
const CANONICALS = ['09988.HK', '603999.SH', '519999.SH', '118999.SH'];

async function sourceIds() {
  const map = {};
  for (const code of ['tencent', 'xueqiu', 'sina', 'tushare']) {
    let row = (await pool.query('SELECT source_id FROM ops.data_sources WHERE lower(source_code)=lower($1) LIMIT 1', [code])).rows[0];
    if (!row) row = (await pool.query("INSERT INTO ops.data_sources(source_code,source_name,source_type,priority) VALUES($1,$1,'quote',10) RETURNING source_id", [code])).rows[0];
    map[code] = row.source_id;
  }
  return map;
}

async function ensureIdentifier(instrumentId, sourceId, type, value) {
  await pool.query(
    `INSERT INTO core.instrument_identifiers(instrument_id,source_id,identifier_type,identifier_value,valid_from)
     VALUES($1,$2,$3,$4,'0001-01-01')
     ON CONFLICT (source_id,identifier_type,identifier_value,valid_from) DO NOTHING`,
    [instrumentId, sourceId, type, value]);
}

async function putCache(row) {
  await pool.query(
    `INSERT INTO market_quote_cache(symbol,source,code,market,name,price,change_pct,quote_time,fetched_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (symbol,source) DO UPDATE SET
       code=EXCLUDED.code, market=EXCLUDED.market, name=EXCLUDED.name, price=EXCLUDED.price,
       change_pct=EXCLUDED.change_pct, quote_time=EXCLUDED.quote_time, fetched_at=EXCLUDED.fetched_at`,
    [row.symbol, row.source, row.code, row.market, row.name, row.price, row.change, row.quote_time, row.fetched_at]);
}

async function run() {
  const savedCache = (await pool.query(
    'SELECT symbol,source,code,market,name,price,change_pct,quote_time,fetched_at FROM market_quote_cache WHERE symbol = ANY($1::text[])',
    [SYMBOLS])).rows;
  const savedCalendar = (await pool.query(
    "SELECT is_open, source_code, raw_payload FROM market.trade_calendar WHERE exchange='HKEX' AND trade_date=$1::date", [DATE])).rows;
  const savedFx = (await pool.query(
    "SELECT source_id, rate FROM market.fx_rates WHERE base_currency='HKD' AND quote_currency='CNY' AND rate_date=$1::date", [DATE])).rows;
  const createdInstruments = [];
  const originalReadStockDailyByDate = require('../dataAccess/marketDatasets').readStockDailyByDate;
  const originalReadSecurityMaster = require('../dataAccess/marketDatasets').readSecurityMaster;
  let server;
  try {
    global.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [fixedTime])); }
      static now() { return RealDate.parse(fixedTime); }
    };
    await pool.query(
      `INSERT INTO market.trade_calendar(exchange,trade_date,is_open,source_code,raw_payload)
       VALUES('HKEX',$1::date,true,'test',$2::jsonb)
       ON CONFLICT(exchange,trade_date) DO UPDATE SET is_open=true,source_code='test',raw_payload=EXCLUDED.raw_payload`,
      [DATE, JSON.stringify({ official_schedule: { is_open: true, session_type: 'full_day', close_time: '16:10' } })]);
    const fxSource = await pool.query('SELECT source_id FROM ops.data_sources ORDER BY source_id LIMIT 1');
    await pool.query(
      `INSERT INTO market.fx_rates(base_currency,quote_currency,rate_date,source_id,rate,fetched_at)
       VALUES('HKD','CNY',$1::date,$2,0.9,$3::timestamptz)
       ON CONFLICT (base_currency,quote_currency,rate_date) DO UPDATE SET source_id=EXCLUDED.source_id, rate=0.9, fetched_at=EXCLUDED.fetched_at`,
      [DATE, fxSource.rows[0].source_id, fixedTime]);

    const sources = await sourceIds();
    for (const canonical of CANONICALS) {
      const existed = (await pool.query('SELECT instrument_id FROM core.instruments WHERE canonical_code=$1', [canonical])).rows[0];
      if (existed) continue;
      const isHk = canonical.endsWith('.HK');
      const info = isHk
        ? { asset: 'stock', market: 'HK', exchange: 'HKEX', currency: 'HKD', name: '阿里巴巴-W' }
        : canonical.startsWith('118999')
          ? { asset: 'convertible_bond', market: 'CN', exchange: 'SSE', currency: 'CNY', name: '转债测试' }
          : canonical.startsWith('519999')
            ? { asset: 'fund', market: 'CN', exchange: 'SSE', currency: 'CNY', name: '基金测试' }
            : { asset: 'stock', market: 'CN', exchange: 'SSE', currency: 'CNY', name: '股票测试' };
      const ins = await pool.query(
        `INSERT INTO core.instruments(canonical_code,name,asset_class,market,exchange_code,currency_code,status)
         VALUES($1,$2,$3,$4,$5,$6,'listed')
         ON CONFLICT(canonical_code) DO NOTHING RETURNING instrument_id`,
        [canonical, info.name, info.asset, info.market, info.exchange, info.currency]);
      if (!ins.rows.length) continue;
      createdInstruments.push(ins.rows[0].instrument_id);
      const digit = canonical.split('.')[0].replace(/^0(?=\d{5}$)/, '');
      if (isHk) {
        await ensureIdentifier(ins.rows[0].instrument_id, sources.tencent, 'quote_symbol', `hk${digit}`);
        await ensureIdentifier(ins.rows[0].instrument_id, sources.xueqiu, 'symbol', `HK${digit}`);
        await ensureIdentifier(ins.rows[0].instrument_id, sources.sina, 'symbol', `hk${digit}`);
      } else {
        const prefix = canonical.endsWith('.SH') ? 'sh' : 'sz';
        await ensureIdentifier(ins.rows[0].instrument_id, sources.tencent, 'quote_symbol', `${prefix}${digit}`);
      }
    }

    await pool.query('DELETE FROM market_quote_cache WHERE symbol = ANY($1::text[])', [SYMBOLS]);
    // 昨日行情缓存（抓取时间为今日 10:30，报价时间仍为昨日）：港股/股票/转债
    await putCache({ symbol: 'hk09988', source: 'tencent', code: '09988', market: 'hk', name: '阿里巴巴-W', price: 345, change: 5, quote_time: '2026-09-24T16:09:31+08:00', fetched_at: fixedTime });
    await putCache({ symbol: 'sh603999', source: 'tencent', code: '603999', market: 'sh', name: '股票测试', price: 10.5, change: 2.3, quote_time: '2026-09-24T15:00:00+08:00', fetched_at: fixedTime });
    await putCache({ symbol: 'sh118999', source: 'tencent', code: '118999', market: 'sh', name: '转债测试', price: 101.2, change: 1.1, quote_time: '2026-09-24T15:00:00+08:00', fetched_at: fixedTime });
    // 今日有效报价（基金，涨 0.2%）
    await putCache({ symbol: 'sh519999', source: 'tencent', code: '519999', market: 'sh', name: '基金测试', price: 2.1, change: 0.2, quote_time: '2026-09-25T10:29:00+08:00', fetched_at: fixedTime });

    // 1) 数据层：quoteDate/todayChange 覆盖四类品种
    const dataQuotes = await readRealtimeQuotes({ codes: ['09988', '603999', '519999', '118999'], cacheOnly: true });
    const qHk = dataQuotes.get('09988.HK');
    const qStock = dataQuotes.get('603999.SH');
    const qFund = dataQuotes.get('519999.SH');
    const qBond = dataQuotes.get('118999.SH');
    assert.equal(qHk?.quoteDate, '2026-09-24');
    assert.equal(qHk?.todayChange, null, '港股昨日报价不得给出今日涨跌');
    assert.equal(qHk?.change, 5, '原始报价涨跌仍属于该报价自身日期');
    assert.equal(qStock?.todayChange, null, 'A 股昨日报价不得给出今日涨跌');
    assert.equal(qFund?.todayChange, 0.2, '基金今日报价必须保留今日涨跌');
    assert.equal(qFund?.quoteDate, '2026-09-25');
    assert.equal(qBond?.todayChange, null, '可转债昨日报价不得给出今日涨跌');

    const cachedBond = await readCachedRealtimeQuotes(['118999.SH']);
    assert.equal(cachedBond.get('118999.SH')?.todayChange, null, '转债缓存读取同样按报价日期校验');

    // 3) 批量行情入口 fetchQuotesByCodes 覆盖四类品种（盘中日线/名称外部取数用空结果隔离）
    require('../dataAccess/marketDatasets').readStockDailyByDate = async () => [];
    require('../dataAccess/marketDatasets').readSecurityMaster = async () => [];
    const batch = await fetchQuotesByCodes(['09988', '603999', '519999', '118999']);
    assert.equal(batch['09988'].change, null, '批量入口港股昨日报价不得带出今日涨跌');
    assert.equal(batch['603999'].change, null, '批量入口 A 股昨日报价不得带出今日涨跌');
    assert.equal(batch['118999'].change, null, '批量入口可转债昨日报价不得带出今日涨跌');
    assert.equal(batch['519999'].change, 0.2, '批量入口基金今日报价应保留今日涨跌');

    // 2) 真实账户路由 /api/data/:name：三源昨日报价均不展示今日涨跌，持仓价格保留有效收盘价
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
       VALUES($1,$2,$3,'09988','阿里巴巴-W',100,345,300,'股权','港股','港股')`, ['f05-pos', U, A]);
    await pool.query("DELETE FROM daily_prices WHERE username=$1 AND account_name=$2", [U, A]);
    await pool.query(
      `INSERT INTO daily_prices(username,account_name,price_date,code,name,price,quality,is_final,source,market)
       VALUES($1,$2,'2026-09-24','09988','阿里巴巴-W',345,'confirmed',true,'test_close_task','HK')`, [U, A]);

    const app = express();
    app.use(express.json());
    app.use(async (req, res, next) => { try { req.session = await testSession(U); next(); } catch (e) { next(e); } });
    app.use('/api', require('../routes/accounts'));
    server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = 'http://127.0.0.1:' + server.address().port;

    for (const [source, change, price] of [['tencent', 5, 345], ['xueqiu', 4, 344], ['sina', 3, 343]]) {
      await pool.query("DELETE FROM market_quote_cache WHERE symbol='hk09988'");
      await putCache({ symbol: 'hk09988', source, code: '09988', market: 'hk', name: '阿里巴巴-W', price, change, quote_time: '2026-09-24T16:09:31+08:00', fetched_at: fixedTime });
      const response = await fetch(base + '/api/data/' + encodeURIComponent(A));
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(body.changes && body.changes['09988'], undefined, `${source} 昨日行情不得作为今日涨跌返回`);
      assert.equal(body.positions.find(p => p.code === '09988')?.price, 345, `${source} 昨日行情只保留既有有效价格 345`);
    }

    // 当日真实平盘：正常返回 0.00%
    await pool.query("DELETE FROM market_quote_cache WHERE symbol='hk09988'");
    await putCache({ symbol: 'hk09988', source: 'tencent', code: '09988', market: 'hk', name: '阿里巴巴-W', price: 346, change: 0, quote_time: '2026-09-25T10:29:31+08:00', fetched_at: fixedTime });
    const flatResponse = await fetch(base + '/api/data/' + encodeURIComponent(A));
    const flatBody = await flatResponse.json();
    assert.equal(flatResponse.status, 200, JSON.stringify(flatBody));
    assert.equal(flatBody.changes && flatBody.changes['09988'], 0, '当日真实平盘必须返回 0.00%');
    assert.equal(flatBody.positions.find(p => p.code === '09988')?.price, 346, '当日有效报价用于持仓价');

    console.log('PASS F-05 昨日行情不再冒充今日涨跌：三源/四类品种按报价日期校验，当日平盘保留 0');
  } finally {
    require('../dataAccess/marketDatasets').readStockDailyByDate = originalReadStockDailyByDate;
    require('../dataAccess/marketDatasets').readSecurityMaster = originalReadSecurityMaster;
    global.Date = RealDate;
    if (server) await new Promise(resolve => server.close(resolve));
    await pool.query('DELETE FROM daily_prices WHERE username=$1', [U]).catch(() => {});
    await pool.query('DELETE FROM positions WHERE username=$1', [U]).catch(() => {});
    await pool.query('DELETE FROM account_data WHERE username=$1', [U]).catch(() => {});
    await pool.query('DELETE FROM accounts WHERE username=$1', [U]).catch(() => {});
    await pool.query('DELETE FROM users WHERE username=$1', [U]).catch(() => {});
    await pool.query('DELETE FROM market_quote_cache WHERE symbol = ANY($1::text[])', [SYMBOLS]).catch(() => {});
    for (const row of savedCache) {
      await pool.query(
        `INSERT INTO market_quote_cache(symbol,source,code,market,name,price,change_pct,quote_time,fetched_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (symbol,source) DO NOTHING`,
        [row.symbol, row.source, row.code, row.market, row.name, row.price, row.change_pct, row.quote_time, row.fetched_at]).catch(() => {});
    }
    for (const id of createdInstruments) {
      await pool.query('DELETE FROM core.instrument_identifiers WHERE instrument_id=$1', [id]).catch(() => {});
      await pool.query('DELETE FROM core.instruments WHERE instrument_id=$1', [id]).catch(() => {});
    }
    await pool.query("DELETE FROM market.trade_calendar WHERE exchange='HKEX' AND trade_date=$1::date", [DATE]).catch(() => {});
    for (const row of savedCalendar) {
      await pool.query(
        `INSERT INTO market.trade_calendar(exchange,trade_date,is_open,source_code,raw_payload)
         VALUES('HKEX',$1::date,$2,$3,$4::jsonb) ON CONFLICT(exchange,trade_date) DO NOTHING`,
        [DATE, row.is_open, row.source_code, JSON.stringify(row.raw_payload)]).catch(() => {});
    }
    await pool.query("DELETE FROM market.fx_rates WHERE base_currency='HKD' AND quote_currency='CNY' AND rate_date=$1::date", [DATE]).catch(() => {});
    for (const row of savedFx) {
      await pool.query(
        `INSERT INTO market.fx_rates(base_currency,quote_currency,rate_date,source_id,rate,fetched_at)
         VALUES('HKD','CNY',$1::date,$2,$3,now()) ON CONFLICT (base_currency,quote_currency,rate_date) DO NOTHING`,
        [DATE, row.source_id, row.rate]).catch(() => {});
    }
    await pool.end();
  }
}

run().catch(err => { console.error(err); process.exitCode = 1; });

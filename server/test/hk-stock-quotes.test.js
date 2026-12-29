'use strict';
// 真路由 → 数据集 → 外部 HTTP 边界 → PG 缓存 → 估值、收盘证据。测试数据随事务回滚。
const assert = require('node:assert/strict');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { TOXIC_FIXTURES: T, withExpressBridge } = require('./helpers/regression-harness');
const { pool } = require('../db/connection');
const { readRealtimeQuotes } = require('../dataAccess/marketDatasets');
const { parseTencentQuoteText } = require('../services/tencentQuote');
const { resolveEffectivePrices } = require('../services/effectivePrice');
const close = require('../jobs/marketClose');
const { mock } = require('node:test');
const date = '2026-11-24';
const at = clock => date + 'T' + clock + '+08:00';
const calls = [];
let phase = 'normal';
function line(symbol, code, price, clock, change = '0') {
  const fields = Array(33).fill('');
  fields[1] = 'name'; fields[2] = code; fields[3] = price;
  fields[30] = date.replaceAll('-', '/') + ' ' + clock;
  fields[32] = change;
  return 'v_' + symbol + '="' + fields.join('~') + '";\n';
}
function httpStub(url, _options, callback) {
  const req = new EventEmitter();
  const res = new EventEmitter();
  const u = new URL(url);
  calls.push(u);
  let body = '';
  res.statusCode = 200;
  if (u.hostname === 'qt.gtimg.cn') {
    if (phase === 'down') res.statusCode = 503;
    else if (phase === 'delayed') body = line('r_hk00598', '00598', 2, '09:45:00');
    else if (phase === 'close') body =
      line('r_hk00598', '00598', 4.99, '16:08:10') + line('hk00598', '00598', 4, '15:55:00');
    else body = line('r_hk00700', '00700', 345, '10:03:00') +
      line('r_hk00598', '00700', 666, '10:03:01') +
      line('r_hk00762', '00762', 0, '10:01:00') +
      line('hkHSI', 'HSI', 21000, '10:04:00') +
      line('sz000700', '000700', 13, '10:04:00');
  } else if (u.hostname === 'stock.xueqiu.com') {
    body = phase === 'down' ? '<html>' : JSON.stringify({ data: [
      { symbol: '00598', current: phase === 'delayed' ? 3 : 4.88, percent: T.UNIT_CANARIES.conversionPremiumPctPoints,
        timestamp: Date.parse(at(phase === 'delayed' ? '10:04:00' : '10:05:00')) },
      { symbol: '00762', current: 99, timestamp: Date.parse(at('20:00:00')) },
      { symbol: '00700', current: 1, timestamp: Date.parse(at('10:06:00')) },
    ] });
  } else if (u.hostname === 'hq.sinajs.cn' && phase !== 'down') {
    const p = Array(19).fill('');
    p[1] = 'Unicom'; p[6] = '5.085'; p[17] = date.replaceAll('-', '/'); p[18] = '10:05:10';
    body = 'var hq_str_rt_hk00762="' + p.join(',') + '";';
  }
  process.nextTick(() => { callback(res); res.emit('data', Buffer.from(body)); res.emit('end'); });
  return req;
}
async function run() {
  const originalGet = https.get, originalQuery = pool.query, originalConnect = pool.connect;
  const originalFetch = global.fetch;
  const db = await originalConnect.call(pool);
  try {
    await db.query('BEGIN');
    let queue = Promise.resolve();
    const runOnDb = (...args) => {
      const result = queue.then(() => db.query(...args));
      queue = result.catch(() => {});
      return result;
    };
    pool.query = runOnDb;
    let spSeq = 0;
    pool.connect = async () => {
      const sp = `test_sp_${++spSeq}`;
      let inTx = false;
      return {
        query: async (sql, params) => {
          const upper = String(sql || '').trim().toUpperCase();
          if (upper === 'BEGIN') { inTx = true; return runOnDb(`SAVEPOINT ${sp}`); }
          if (upper === 'COMMIT') { inTx = false; return runOnDb(`RELEASE SAVEPOINT ${sp}`); }
          if (upper === 'ROLLBACK') { if (!inTx) return { rows: [] }; inTx = false; return runOnDb(`ROLLBACK TO SAVEPOINT ${sp}`); }
          return runOnDb(sql, params);
        },
        release: () => {},
      };
    };
    https.get = httpStub;
    global.fetch = (url, ...rest) => {
      if (!/^https:\/\/(stock\.xueqiu\.com|hq\.sinajs\.cn)\//.test(String(url))) return originalFetch(url, ...rest);
      return new Promise(resolve => httpStub(url, {}, res => {
        res.on('data', body => resolve(new globalThis.Response(body, { status: res.statusCode })));
      }));
    };
    mock.timers.enable({ apis: ['Date'], now: Date.parse(at('10:06:00')) });
    await db.query("INSERT INTO market.trade_calendar(exchange,trade_date,is_open,source_code) VALUES('HKEX',$1,true,'test') ON CONFLICT(exchange,trade_date) DO UPDATE SET is_open=true,raw_payload='{}'", [date]);
    // CI 空库没有业务库的证券主档样本：测试自备本轮涉及的最小主档（事务内回滚，不污染业务库）。
    for (const [canonical, name, assetClass, market, exchange, currency] of [
      ['000700.SZ', '模塑科技', 'stock', 'CN', 'SZSE', 'CNY'],
      ['00598.HK', '中国外运', 'stock', 'HK', 'HKEX', 'HKD'],
      ['00700.HK', '腾讯控股', 'stock', 'HK', 'HKEX', 'HKD'],
      ['00762.HK', '中国联通', 'stock', 'HK', 'HKEX', 'HKD'],
      ['HSI.HK', '恒生指数', 'index', 'HK', 'HKEX', 'HKD'],
    ]) {
      await db.query(
        `INSERT INTO core.instruments(canonical_code,name,asset_class,market,exchange_code,currency_code,status)
         VALUES($1,$2,$3,$4,$5,$6,'listed') ON CONFLICT(canonical_code) DO NOTHING`,
        [canonical, name, assetClass, market, exchange, currency]);
    }
    const parsed = parseTencentQuoteText(line('r_hk00700', '00700', 345, '10:03:00'));
    assert.equal(parsed.get('hk00700')?.market, 'hk', '实时前缀必须归回标准港股身份');
    const who = 'hk_q_' + process.pid;
    const { rows: [user] } = await db.query("INSERT INTO users(username,password,auth_version,status) VALUES($1,'test',1,'active') RETURNING subject_id::text", [who]);
    await db.query('DELETE FROM market_quote_cache WHERE symbol=ANY($1)', [['hk00700','hk00598','hk00762','hkHSI','sz000700']]);
    await withExpressBridge(app => app.use('/api', require('../routes/market')), {
      session: { user: who, subjectId: user.subject_id, authVersion: 1 },
    }, async bridge => {
      const result = await bridge.fetch('/api/quotes?codes=00700,00598,00762,00700');
      const data = await result.json();
      assert.equal(result.status, 200, JSON.stringify(data));
      assert.equal(data['00700'].change, 0, JSON.stringify({data, calls}));
      assert.equal(data['00598'].source, 'xueqiu');
      assert.equal(data['00598'].change, 40.82);
      assert.equal(data['00762'].source, 'sina');
      assert.equal(data['00762'].change, null);
    });
    assert.deepEqual(calls.map(u => u.hostname), ['qt.gtimg.cn','stock.xueqiu.com','hq.sinajs.cn']);
    assert.equal(calls[0].pathname, '/q=r_hk00700,r_hk00598,r_hk00762');
    assert.equal(calls[1].searchParams.get('symbol'), '00598,00762');
    assert.equal(calls[2].pathname, '/list=rt_hk00762');
    const codes = ['00598.HK', '00762.HK', T.HOMOMORPHIC_CODES.hkStock];
    const cached = await readRealtimeQuotes({ codes, cacheOnly: true });
    assert.equal(calls.length, 3);
    assert.equal(cached.get('00598.HK').source, 'xueqiu');
    assert.ok(cached.get('00762.HK').quote_time instanceof Date);
    const mixed = await readRealtimeQuotes({ codes: [T.HOMOMORPHIC_CODES.cnStock, T.HOMOMORPHIC_CODES.hkStock, 'HSI'], force: true });
    assert.equal(mixed.get('000700.SZ').price, 13);
    assert.equal(mixed.get('00700.HK').price, 345);
    assert.equal(mixed.get('HSI').price, 21000);
    assert.ok(calls.at(-1).pathname.includes('hkHSI'));
    assert.equal(calls.length, 4);
    phase = 'delayed';
    const checked = await readRealtimeQuotes({ codes: ['00598.HK'], force: true });
    assert.equal(checked.get('00598.HK').price, 4.88, '两个源均倒退时保留原来的较新价');
    assert.equal(calls[5].hostname, 'stock.xueqiu.com', '强刷遇到延迟报价只补取缺口');
    assert.equal(calls.length, 6);
    phase = 'down';
    const fallback = await readRealtimeQuotes({ codes, force: true });
    assert.equal(fallback.get('00598.HK').price, 4.88);
    assert.equal(fallback.get('00762.HK').price, 5.085);
    const state = { market: 'HK', status: 'open', isAfterMarketClose: true, closeTime: '16:10' };
    const record = row => close.buildCloseRecord({row, market: 'HK', label: '港股', state, cnDate: date, now: at('16:30:00')});
    const row = cached.get('00598.HK');
    assert.equal(record(row).is_final, null);
    assert.equal(record({...row,quote_time: T.PG_TIMESTAMPTZ_CROSS_UTC_DAY()}).is_final, null);
    const prices = await resolveEffectivePrices({ username: who, accountName: T.HEX64_ACCOUNT_ID,
      subjects: [{code:'00598',market:'HK'}], mode:'current', asOf:date, at:at('10:06:00'), query: pool.query });
    assert.equal(prices.prices.get('HK|00598')?.sourceRef, 'market_quote_cache:xueqiu');
    mock.timers.setTime(Date.parse(at('16:30:00')));
    const closeOptions = { codes: ['00598.HK'], businessDate: date, force: true };
    const unconfirmed = await readRealtimeQuotes(closeOptions);
    assert.equal(unconfirmed.get('00598.HK').source, 'tencent');
    assert.equal(record(unconfirmed.get('00598.HK')).is_final, null, '不能用盘中备源冒充腾讯终盘');
    phase = 'close';
    const final = close.quoteForCode(await readRealtimeQuotes(closeOptions), '00598.HK');
    assert.equal(calls.at(-1).pathname, '/q=r_hk00598,hk00598');
    assert.equal(final.price, 4.99);
    assert.equal(final.source, 'tencent');
    assert.equal(record(final).is_final, true);
    assert.equal(record(final).evidence.priceBasis, 'tencent_post_close_quote');
    console.log('PASS HK multi-source quotes, cache, A/H, index, close');
  } finally {
    mock.timers.reset(); https.get = originalGet; global.fetch = originalFetch; pool.query = originalQuery; pool.connect = originalConnect;
    await db.query('ROLLBACK'); db.release();
  }
}
run().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => pool.end());

'use strict';
// Q01/Q02 身份隔离回归：
// 1) 同一市场同为 CN 的深市股票 000001 与沪市指数 000001.SH 同码不同证券，不得串价；
//    指数点位不能作为股票缺价兜底，也不能让账户估值假完整。
// 2) 港股 00700.HK 与深市 000700.SZ、补零六位同形关系，各自身份独立；
//    混合请求保留标准键，禁止裸代码串到别的证券。
// 走真实 readRealtimeQuotes / resolveEffectivePrices + PostgreSQL 行情缓存，测试数据随事务回滚。
const assert = require('node:assert/strict');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { mock } = require('node:test');
const { TOXIC_FIXTURES: T } = require('./helpers/regression-harness');
const { pool } = require('../db/connection');
const { readRealtimeQuotes } = require('../dataAccess/marketDatasets');
const { resolveEffectivePrices, priceKey } = require('../services/effectivePrice');
const { clearIdentifierCache } = require('../services/securityIdentity');

const date = '2026-12-18';
const at = clock => `${date}T${clock}+08:00`;
const calls = [];

function line(wireSymbol, code, price, clock, change = '0') {
  const f = Array(33).fill('');
  f[1] = 'name-' + wireSymbol;
  f[2] = code;
  f[3] = String(price);
  f[4] = String(Number(price) - 0.1);
  f[30] = date.replaceAll('-', '/') + ' ' + clock;
  f[32] = change;
  return 'v_' + wireSymbol + '="' + f.join('~') + '";\n';
}

const WIRE = {
  sz000001: { code: '000001', price: 11.74, clock: '10:03:00', change: '0.85' },
  sh000001: { code: '000001', price: 3626.22, clock: '10:03:01', change: '-0.12' },
  sz000700: { code: '000700', price: 18.53, clock: '10:03:00', change: '0.2' },
  hk00700: { code: '00700', price: 345.0, clock: '10:03:00', change: '1.1' },
};

function httpStub(url, _options, callback) {
  const req = new EventEmitter();
  const res = new EventEmitter();
  const u = new URL(url);
  calls.push(u);
  let body = '';
  res.statusCode = 200;
  if (u.hostname === 'qt.gtimg.cn') {
    const rawSymbols = u.pathname.slice(1).replace(/^q=/, '').split(',').filter(Boolean);
    body = rawSymbols.map(wire => {
      const base = wire.replace(/^r_/, '');
      const def = WIRE[base];
      return def ? line(wire, def.code, def.price, def.clock, def.change) : '';
    }).join('');
  }
  process.nextTick(() => { callback(res); res.emit('data', Buffer.from(body, 'utf8')); res.emit('end'); });
  return req;
}

async function ensureInstrument(db, { canonical, name, assetClass, market, exchange }) {
  const res = await db.query(
    `INSERT INTO core.instruments(canonical_code,name,asset_class,market,exchange_code,currency_code,status)
     VALUES($1,$2,$3,$4,$5,$6,'listed')
     ON CONFLICT (canonical_code) DO UPDATE SET
       name=CASE WHEN COALESCE(core.instruments.name,'')='' THEN EXCLUDED.name ELSE core.instruments.name END,
       asset_class=EXCLUDED.asset_class, market=EXCLUDED.market, exchange_code=EXCLUDED.exchange_code
     RETURNING instrument_id`,
    [canonical, name, assetClass, market, exchange, market === 'HK' ? 'HKD' : 'CNY']
  );
  return res.rows[0].instrument_id;
}

async function ensureTencentIdentifier(db, instrumentId, symbol) {
  const exists = await db.query(
    `SELECT 1 FROM core.instrument_identifiers x JOIN ops.data_sources d ON d.source_id=x.source_id
      WHERE x.instrument_id=$1 AND lower(d.source_code)='tencent'
        AND x.identifier_type='quote_symbol' AND upper(x.identifier_value)=upper($2) LIMIT 1`,
    [instrumentId, symbol]
  );
  if (exists.rows.length) return;
  let src = await db.query("SELECT source_id FROM ops.data_sources WHERE lower(source_code)='tencent' LIMIT 1");
  if (!src.rows.length) {
    await db.query("INSERT INTO ops.data_sources(source_code,source_name,source_type,priority) VALUES('tencent','腾讯行情','quote',10) ON CONFLICT(source_code) DO NOTHING");
    src = await db.query("SELECT source_id FROM ops.data_sources WHERE lower(source_code)='tencent' LIMIT 1");
  }
  await db.query(
    `INSERT INTO core.instrument_identifiers(instrument_id,source_id,identifier_type,identifier_value,valid_from)
     VALUES($1,$2,'quote_symbol',$3,'0001-01-01')
     ON CONFLICT (source_id,identifier_type,identifier_value,valid_from) DO NOTHING`,
    [instrumentId, src.rows[0].source_id, symbol]
  );
}

async function putCache(db, rows) {
  for (const row of rows) {
    await db.query(
      `INSERT INTO market_quote_cache(symbol,source,code,market,name,price,change_pct,quote_time,fetched_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,now())
       ON CONFLICT (symbol,source) DO UPDATE SET
         code=EXCLUDED.code, market=EXCLUDED.market, name=EXCLUDED.name,
         price=EXCLUDED.price, change_pct=EXCLUDED.change_pct,
         quote_time=EXCLUDED.quote_time, fetched_at=now()`,
      [row.symbol, row.source || 'tencent', row.code, row.market, row.name || '', row.price, row.change, row.quoteTime]
    );
  }
}

async function run() {
  const originalGet = https.get;
  const originalFetch = global.fetch;
  const originalQuery = pool.query, originalConnect = pool.connect;
  const db = await originalConnect.call(pool);
  const who = 'q01_q02_' + process.pid;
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
      return Promise.resolve(new globalThis.Response('', { status: 200 }));
    };
    mock.timers.enable({ apis: ['Date'], now: Date.parse(at('10:06:00')) });
    clearIdentifierCache();

    await db.query("INSERT INTO market.trade_calendar(exchange,trade_date,is_open,source_code) VALUES('HKEX',$1,true,'test') ON CONFLICT(exchange,trade_date) DO UPDATE SET is_open=true,raw_payload='{}'", [date]);
    const { rows: [user] } = await db.query(
      "INSERT INTO users(username,password,auth_version,status) VALUES($1,'test',1,'active') RETURNING subject_id::text", [who]
    );
    assert.ok(user && user.subject_id, '测试用户创建失败');

    const stockSz = await ensureInstrument(db, { canonical: '000001.SZ', name: '平安银行', assetClass: 'stock', market: 'CN', exchange: 'SZSE' });
    await ensureTencentIdentifier(db, stockSz, 'sz000001');
    const indexSh = await ensureInstrument(db, { canonical: '000001.SH', name: '上证指数', assetClass: 'index', market: 'CN', exchange: 'SSE' });
    await ensureTencentIdentifier(db, indexSh, 'sh000001');
    await ensureInstrument(db, { canonical: '000300.SH', name: '沪深300', assetClass: 'index', market: 'CN', exchange: 'SSE' });
    const hkStock = await ensureInstrument(db, { canonical: '00700.HK', name: '腾讯控股', assetClass: 'stock', market: 'HK', exchange: 'HKEX' });
    await ensureTencentIdentifier(db, hkStock, 'hk00700');
    const cnStock = await ensureInstrument(db, { canonical: '000700.SZ', name: '模塑科技', assetClass: 'stock', market: 'CN', exchange: 'SZSE' });
    await ensureTencentIdentifier(db, cnStock, 'sz000700');
    clearIdentifierCache();

    await db.query('DELETE FROM daily_prices WHERE code = ANY($1::text[])', [['000001', '000300', '000700', '00700']]);
    await db.query('DELETE FROM market_quote_cache WHERE code = ANY($1::text[]) OR symbol = ANY($2::text[])',
      [['000001', '000300', '000700', '00700'], ['sz000001', 'sh000001', 'sh000300', 'hk00700', 'sz000700']]);

    const resolve = (subjects) => resolveEffectivePrices({
      username: who, accountName: T.HEX64_ACCOUNT_ID, asOf: date, mode: 'current', at: at('10:06:00'),
      subjects: Array.isArray(subjects) ? subjects : [subjects], query: pool.query,
    });

    // Q01-1：指数报价更新（同批、同秒/不同秒），深市股票 000001 只能取股票价格 11.74
    await putCache(db, [
      { symbol: 'sz000001', code: '000001', market: 'sz', name: '平安银行', price: 11.74, change: 0.85, quoteTime: at('10:04:00') },
      { symbol: 'sh000001', code: '000001', market: 'sh', name: '上证指数', price: 3626.22, change: -0.12, quoteTime: at('10:04:30') },
    ]);
    const indexNewer = await resolve({ code: '000001', subtype: '深市' });
    const stockRow = indexNewer.prices.get(priceKey('CN', '000001'));
    assert.ok(stockRow, '股票应拿到自身报价，不能因指数更新而缺失');
    assert.equal(stockRow.price, 11.74, '指数点位较新时，深市股票不得被 sh000001 串价');
    assert.equal(indexNewer.status.complete, true);

    // Q01-2：反序（股票报价较新）
    await putCache(db, [
      { symbol: 'sz000001', code: '000001', market: 'sz', name: '平安银行', price: 11.74, change: 0.85, quoteTime: at('10:04:30') },
      { symbol: 'sh000001', code: '000001', market: 'sh', name: '上证指数', price: 3626.22, change: -0.12, quoteTime: at('10:04:00') },
    ]);
    const stockNewer = await resolve({ code: '000001', subtype: '深市' });
    assert.equal(stockNewer.prices.get(priceKey('CN', '000001')).price, 11.74, '股票报价较新时仍取股票价格');

    // Q01-3：同秒并列（身份不能靠时间先后裁决）
    await putCache(db, [
      { symbol: 'sh000001', code: '000001', market: 'sh', name: '上证指数', price: 3626.22, change: -0.12, quoteTime: at('10:04:00') },
      { symbol: 'sz000001', code: '000001', market: 'sz', name: '平安银行', price: 11.74, change: 0.85, quoteTime: at('10:04:00') },
    ]);
    const sameSecond = await resolve({ code: '000001', subtype: '深市' });
    assert.equal(sameSecond.prices.get(priceKey('CN', '000001')).price, 11.74, '同秒并列必须按证券身份取股票价格');

    // Q01-4：仅剩指数报价，股票不得用指数兜底，也不能假完整
    await db.query("DELETE FROM market_quote_cache WHERE symbol='sz000001'");
    const indexOnly = await resolve({ code: '000001', subtype: '深市' });
    assert.equal(indexOnly.prices.has(priceKey('CN', '000001')), false, '股票缺失时不得用指数点位作为股票价格');
    assert.equal(indexOnly.status.complete, false, '缺股票报价时估值不得标记完整');

    // Q01-5：仅剩股票报价
    await putCache(db, [
      { symbol: 'sz000001', code: '000001', market: 'sz', name: '平安银行', price: 11.74, change: 0.85, quoteTime: at('10:04:00') },
    ]);
    const stockOnly = await resolve({ code: '000001', subtype: '深市' });
    assert.equal(stockOnly.prices.get(priceKey('CN', '000001')).price, 11.74);
    assert.equal(stockOnly.status.complete, true);

    // Q01-6：主档只有沪市指数 000300.SH、没有 000300.SZ 股票时，不得预设深市股票并拿指数点位兜底
    await putCache(db, [
      { symbol: 'sh000300', code: '000300', market: 'sh', name: '沪深300', price: 3997.33, change: 0.2, quoteTime: at('10:04:00') },
    ]);
    const noSuchStock = await resolve({ code: '000300', subtype: '深市' });
    assert.equal(noSuchStock.prices.has(priceKey('CN', '000300')), false, '主档无对应深市股票时不得读取沪市指数报价');
    assert.equal(noSuchStock.status.complete, false);

    // Q01-7 / 混合请求普通与强刷：实时批量接口保留标准键，裸代码不因输入顺序被覆盖
    await db.query("DELETE FROM market_quote_cache WHERE symbol=ANY($1::text[])", [['sz000001', 'sh000001']]);
    calls.length = 0;
    const forceMixed = await readRealtimeQuotes({ codes: ['000001.SZ', '000001.SH'], force: true });
    assert.equal(forceMixed.get('000001.SZ')?.price, 11.74, '强刷混合请求 000001.SZ 必须为股票价');
    assert.equal(forceMixed.get('000001.SH')?.price, 3626.22, '强刷混合请求 000001.SH 必须为指数点位');
    assert.equal(forceMixed.has('000001'), false, '混合请求存在两个同名裸代码时不得输出裸代码键');
    assert.ok(calls.at(-1).pathname.includes('q=sz000001,sh000001'), '股票与指数应同批查询');

    const reversedForce = await readRealtimeQuotes({ codes: ['000001.SH', '000001.SZ'], force: true });
    assert.equal(reversedForce.get('000001.SZ')?.price, 11.74, '反序请求 000001.SZ 结果不得变化');
    assert.equal(reversedForce.get('000001.SH')?.price, 3626.22, '反序请求 000001.SH 结果不得变化');
    assert.equal(reversedForce.has('000001'), false, '反序混合请求同样不得输出裸代码键');

    calls.length = 0;
    const normalMixed = await readRealtimeQuotes({ codes: ['000001.SZ', '000001.SH'] });
    assert.equal(normalMixed.get('000001.SZ')?.price, 11.74, '普通混合读取 000001.SZ 必须为股票价');
    assert.equal(normalMixed.get('000001.SH')?.price, 3626.22, '普通混合读取 000001.SH 必须为指数点位');
    assert.equal(normalMixed.has('000001'), false, '普通混合读取不得输出裸代码键');
    assert.equal(calls.length, 0, '缓存有效时普通读取不得外采');

    // 缓存最新报价（sh000001 时间更新）状态下，统一估值取股票仍为 11.74
    const afterRead = await resolve({ code: '000001', subtype: '深市' });
    assert.equal(afterRead.prices.get(priceKey('CN', '000001')).price, 11.74, '缓存写入后估值仍按股票身份取价');

    // Q02：港股 00700.HK、深市 000700.SZ、历史补零六位同形请求，身份互不串用
    await putCache(db, [
      { symbol: 'hk00700', code: '00700', market: 'hk', name: '腾讯控股', price: 345, change: 1.1, quoteTime: at('10:04:00') },
      { symbol: 'sz000700', code: '000700', market: 'sz', name: '模塑科技', price: 18.53, change: 0.2, quoteTime: at('10:04:10') },
    ]);
    const bothMarkets = await resolve([{ code: '00700', subtype: '港股' }, { code: '000700', subtype: '深市' }]);
    assert.equal(bothMarkets.prices.get(priceKey('HK', '00700')).price, 345, '港股 00700 取港股报价');
    assert.equal(bothMarkets.prices.get(priceKey('CN', '000700')).price, 18.53, '深市 000700 取深市报价');
    const paddedHk = await resolve({ code: '000700', subtype: '港股' });
    assert.equal(paddedHk.prices.get(priceKey('HK', '000700')).price, 345, '补零六位港股同形请求仍按港股 00700 取价');
    assert.equal(paddedHk.prices.get(priceKey('CN', '000700')), undefined, '港股请求不得借用深市 000700 价格');

    const hkMixed = await readRealtimeQuotes({ codes: ['00700', '000700', '00700.HK', '000700.SZ'], force: true });
    assert.equal(hkMixed.get('00700.HK')?.price, 345, '混合请求港股 00700.HK 取港股价');
    assert.equal(hkMixed.get('000700.SZ')?.price, 18.53, '混合请求 000700.SZ 取深市价');

    console.log('PASS Q01/Q02 同码证券身份隔离、混合请求标准键与缺失兜底');
  } finally {
    mock.timers.reset();
    https.get = originalGet;
    global.fetch = originalFetch;
    pool.query = originalQuery;
    pool.connect = originalConnect;
    clearIdentifierCache();
    await db.query('ROLLBACK');
    db.release();
  }
}

run().catch(err => { console.error(err); process.exitCode = 1; }).finally(() => pool.end());

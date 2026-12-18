'use strict';
// 第一轮综合验收 F-01 回归：
// 生产主档 49 只 .HK 证券的 exchange_code 被历史任务写成 SZSE。统一估值必须综合规范代码后缀、
// 市场、币种与供应商代码映射确认港股身份，仍采用有效行情缓存并让估值完整；同时保留 000001.SZ /
// 000001.SH 同码股票与指数隔离；主档写入入口（stockProjectionRepository.ensureMaster 与
// ensureInstrumentIdentity）不得再把 .HK 写成 SZSE。
// 真实 resolveEffectivePrices + PostgreSQL，事务内执行并回滚。
const assert = require('node:assert/strict');
const { mock } = require('node:test');
const { TOXIC_FIXTURES: T } = require('./helpers/regression-harness');
const { pool } = require('../db/connection');
const { resolveEffectivePrices, priceKey } = require('../services/effectivePrice');
const { ensureInstrumentIdentity, clearIdentifierCache } = require('../services/securityIdentity');
const { ensureMaster } = require('../repositories/stockProjectionRepository');

const date = '2026-12-18';
const at = clock => `${date}T${clock}+08:00`;

// 截图中的 9 只港股（生产主档实测 exchange_code 均为 SZSE）
const HK = [
  ['00598', '中国外运', 4.875],
  ['02688', '新奥能源', 50.0],
  ['01186', '中国铁建', 3.87],
  ['01958', '北京汽车', 0.47],
  ['01066', '威高股份', 3.475],
  ['00762', '中国联通', 5.12],
  ['00874', '白云山', 12.37],
  ['02314', '理文造纸', 2.9],
  ['00363', '上海实业控股', 12.98],
];

async function sourceIds(db, codes) {
  const map = {};
  for (const code of codes) {
    const found = await db.query('SELECT source_id FROM ops.data_sources WHERE lower(source_code)=lower($1) LIMIT 1', [code]);
    if (found.rows.length) { map[code] = found.rows[0].source_id; continue; }
    const inserted = await db.query(
      "INSERT INTO ops.data_sources(source_code,source_name,source_type,priority) VALUES($1,$1,'quote',10) RETURNING source_id", [code]);
    map[code] = inserted.rows[0].source_id;
  }
  return map;
}

async function addIdentifier(db, instrumentId, sourceId, type, value) {
  await db.query(
    `INSERT INTO core.instrument_identifiers(instrument_id,source_id,identifier_type,identifier_value,valid_from)
     VALUES($1,$2,$3,$4,'0001-01-01')
     ON CONFLICT (source_id,identifier_type,identifier_value,valid_from) DO NOTHING`,
    [instrumentId, sourceId, type, value]);
}

async function putCache(db, symbol, source, code, market, name, price, change, quoteTime) {
  await db.query(
    `INSERT INTO market_quote_cache(symbol,source,code,market,name,price,change_pct,quote_time,fetched_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8)
     ON CONFLICT (symbol,source) DO UPDATE SET
       code=EXCLUDED.code, market=EXCLUDED.market, name=EXCLUDED.name,
       price=EXCLUDED.price, change_pct=EXCLUDED.change_pct,
       quote_time=EXCLUDED.quote_time, fetched_at=EXCLUDED.fetched_at`,
    [symbol, source, code, market, name, price, change, quoteTime]);
}

async function run() {
  const originalQuery = pool.query;
  const db = await pool.connect();
  const who = 'f01_hk_' + process.pid;
  const hkCanonicals = HK.map(([code]) => `${code}.HK`);
  const cleanupSymbols = [...HK.map(([code]) => `hk${code}`), 'hk00941', 'hk09988', 'sz000001', 'sh000001'];
  try {
    await db.query('BEGIN');
    let queue = Promise.resolve();
    pool.query = (...args) => {
      const result = queue.then(() => db.query(...args));
      queue = result.catch(() => {});
      return result;
    };
    mock.timers.enable({ apis: ['Date'], now: Date.parse(at('10:06:00')) });
    clearIdentifierCache();

    await db.query(
      `INSERT INTO market.trade_calendar(exchange,trade_date,is_open,source_code,raw_payload)
       VALUES('HKEX',$1::date,true,'test','{}')
       ON CONFLICT(exchange,trade_date) DO UPDATE SET is_open=true,raw_payload='{}'`, [date]);
    await db.query("INSERT INTO users(username,password,auth_version,status) VALUES($1,'test',1,'active')", [who]);

    await db.query('DELETE FROM market_quote_cache WHERE symbol = ANY($1::text[])', [cleanupSymbols]);

    const sources = await sourceIds(db, ['tencent', 'xueqiu', 'sina', 'tushare']);

    // 生产异常夹具：9 只港股主档 exchange_code 全部是 SZSE（正确应为 HKEX）
    for (const [code, name, price] of HK) {
      const canonical = `${code}.HK`;
      const ins = await db.query(
        `INSERT INTO core.instruments(canonical_code,name,asset_class,market,exchange_code,currency_code,status)
         VALUES($1,$2,'stock','HK','SZSE','HKD','listed')
         ON CONFLICT(canonical_code) DO UPDATE SET
           name=EXCLUDED.name, asset_class='stock', market='HK', exchange_code='SZSE', currency_code='HKD', status='listed'
         RETURNING instrument_id`, [canonical, name]);
      const id = ins.rows[0].instrument_id;
      await addIdentifier(db, id, sources.tencent, 'quote_symbol', `hk${code}`);
      await addIdentifier(db, id, sources.xueqiu, 'symbol', `HK${code}`);
      await addIdentifier(db, id, sources.sina, 'symbol', `hk${code}`);
      await addIdentifier(db, id, sources.tushare, 'ts_code', canonical);
      // 三源缓存：腾讯报价最新
      await putCache(db, `hk${code}`, 'tencent', code, 'hk', name, price, 1.2, at('10:04:00'));
      await putCache(db, `hk${code}`, 'xueqiu', code, 'hk', name, price, 1.2, at('10:03:50'));
      await putCache(db, `hk${code}`, 'sina', code, 'hk', name, price, 1.2, at('10:03:40'));
    }

    const result = await resolveEffectivePrices({
      username: who, accountName: T.HEX64_ACCOUNT_ID, asOf: date, mode: 'current', at: at('10:06:00'),
      subjects: HK.map(([code, name]) => ({ code, name, market: '港股', subtype: '港股', quoteCurrency: 'HKD' })),
      query: pool.query,
    });
    for (const [code, name, expected] of HK) {
      const row = result.prices.get(priceKey('HK', code));
      assert.ok(row, `${code} 在异常主档交易所下仍必须采用有效报价（${name}）`);
      assert.equal(row.price, expected, `${code} 采用的价格必须与有效报价一致`);
      assert.equal(row.sourceRef, 'market_quote_cache:tencent', `${code} 应取最新腾讯缓存而非错价或缺失`);
    }
    assert.equal(result.missing.length, 0, '9 只港股不得因主档交易所异常被判缺价');
    assert.equal(result.status.complete, true, '9 只港股估值完整性必须为真');

    // 同码隔离不得放宽：深市股票 000001 与沪市指数 000001.SH 仍各取各价
    const stock = await db.query(
      `INSERT INTO core.instruments(canonical_code,name,asset_class,market,exchange_code,currency_code,status)
       VALUES('000001.SZ','平安银行','stock','CN','SZSE','CNY','listed')
       ON CONFLICT(canonical_code) DO UPDATE SET exchange_code='SZSE', market='CN'
       RETURNING instrument_id`);
    await addIdentifier(db, stock.rows[0].instrument_id, sources.tencent, 'quote_symbol', 'sz000001');
    const index = await db.query(
      `INSERT INTO core.instruments(canonical_code,name,asset_class,market,exchange_code,currency_code,status)
       VALUES('000001.SH','上证指数','index','CN','SSE','CNY','listed')
       ON CONFLICT(canonical_code) DO UPDATE SET exchange_code='SSE', market='CN'
       RETURNING instrument_id`);
    await addIdentifier(db, index.rows[0].instrument_id, sources.tencent, 'quote_symbol', 'sh000001');
    await putCache(db, 'sz000001', 'tencent', '000001', 'sz', '平安银行', 11.74, 0.85, at('10:04:00'));
    await putCache(db, 'sh000001', 'tencent', '000001', 'sh', '上证指数', 3626.22, -0.12, at('10:04:30'));
    const isolated = await resolveEffectivePrices({
      username: who, accountName: T.HEX64_ACCOUNT_ID, asOf: date, mode: 'current', at: at('10:06:00'),
      subjects: [{ code: '000001', name: '平安银行', subtype: '深市' }],
      query: pool.query,
    });
    assert.equal(isolated.prices.get(priceKey('CN', '000001'))?.price, 11.74, '指数点位较新时仍不得串给深市股票');
    assert.equal(isolated.status.complete, true);

    // 主档写入源头：ensureMaster 处理 .HK 投影时必须写 HKEX，不再落 SZSE
    await db.query(
      `INSERT INTO core.instruments(canonical_code,name,asset_class,market,exchange_code,currency_code,status)
       VALUES('00941.HK','中国移动','stock','HK','SZSE','HKD','listed')
       ON CONFLICT(canonical_code) DO UPDATE SET exchange_code='SZSE'`);
    await ensureMaster(db, '00941.HK', {}, { name: '中国移动', market: 'HK', data: {} });
    const projected = await db.query("SELECT exchange_code,currency_code,market FROM core.instruments WHERE canonical_code='00941.HK'");
    assert.equal(projected.rows[0].exchange_code, 'HKEX', '股票投影写入 .HK 主档交易所必须为 HKEX');
    assert.equal(projected.rows[0].currency_code, 'HKD');

    // 统一主档写入口归一：即使调用方传入冲突交易所，.HK 仍写 HKEX
    await ensureInstrumentIdentity({
      canonicalCode: '09988.HK', name: '阿里巴巴', assetClass: 'stock', market: 'HK',
      exchangeCode: 'SZSE', currencyCode: 'HKD',
    }, db.query.bind(db));
    const normalized = await db.query("SELECT exchange_code FROM core.instruments WHERE canonical_code='09988.HK'");
    assert.equal(normalized.rows[0].exchange_code, 'HKEX', '主档写入口不得把 .HK 证券登记为 SZSE');

    console.log('PASS F-01 异常主档交易所下 9 只港股采用有效报价、同码隔离保留与主档写入不再落 SZSE');
  } finally {
    mock.timers.reset();
    pool.query = originalQuery;
    clearIdentifierCache();
    await db.query('ROLLBACK');
    db.release();
  }
}

run().catch(err => { console.error(err); process.exitCode = 1; }).finally(() => pool.end());

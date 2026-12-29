'use strict';
// A 股个股、常见境内指数、可转债与场内基金（ETF/LOF/REITs）备源回归（方案 P1，按品种准入）：
// 腾讯缺失/延迟时依次由雪球、新浪补取；中证全指新浪无效行与停牌转债新浪零值不得采用；
// 未准入品种（信用债）不因本规则改变来源。
// 走真实 readRealtimeQuotes + PostgreSQL 行情缓存，测试数据随事务回滚。
const assert = require('node:assert/strict');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { mock } = require('node:test');
const { pool } = require('../db/connection');
const { readRealtimeQuotes } = require('../dataAccess/marketDatasets');

const date = '2026-12-18';
const at = clock => `${date}T${clock}+08:00`;
const calls = [];
let mode = 'xueqiu';

function tencentLine(wireSymbol, code, price, clock, change = '0') {
  const f = Array(33).fill('');
  f[1] = 'name-' + code;
  f[2] = code;
  f[3] = String(price);
  f[4] = String(Number(price) - 0.1);
  f[30] = date.replaceAll('-', '/') + ' ' + clock;
  f[32] = change;
  return 'v_' + wireSymbol + '="' + f.join('~') + '";\n';
}

function sinaRow(symbol, name, prevClose, price) {
  const f = Array(33).fill('');
  f[0] = name;
  f[1] = String(prevClose);
  f[2] = String(prevClose);
  f[3] = String(price);
  f[30] = date;
  f[31] = '10:05:10';
  return 'var hq_str_' + symbol + '="' + f.join(',') + '";';
}

const XUEQIU_VALUES = {
  SH600519: { current: 1506, percent: 1.2 },
  SZ000001: { current: 11.74, percent: 0.85 },
  SH000001: { current: 3626.22, percent: -0.1 },
  SH000985: { current: 4991.9, percent: -0.4 },
  SH113575: { current: 81.438, percent: 0 },
  SZ128044: { current: 71.372, percent: 0 },
  SH510300: { current: 4.07, percent: 0.02 },
  SZ161725: { current: 0.612, percent: 0.49 },
  SH508000: { current: 1.562, percent: -0.89 },
};

function httpStub(url, _options, callback) {
  const req = new EventEmitter();
  const res = new EventEmitter();
  const u = new URL(url);
  calls.push(u);
  let body = '';
  res.statusCode = 200;
  if (u.hostname === 'qt.gtimg.cn') {
    if (mode === 'down' || mode === 'no985' || mode === 'sinaDown') res.statusCode = 503;
    else {
      const clock = mode === 'normal' ? '10:03:00' : '09:40:00';
      const raw = u.pathname.slice(1).replace(/^q=/, '').split(',').filter(Boolean);
      const map = {
        sh600519: ['600519', 1521.99],
        sz000001: ['000001', 11.75],
        sh000001: ['000001', 3615.53],
        sh000985: ['000985', 4991.9],
        sh113575: ['113575', 81.438],
        sz128044: ['128044', 71.372],
        sh510300: ['510300', 4.07],
        sz161725: ['161725', 0.612],
        sh508000: ['508000', 1.562],
      };
      body = raw.map(w => {
        const def = map[w];
        return def ? tencentLine(w, def[0], def[1], clock, '0.20') : '';
      }).join('');
    }
  } else if (u.hostname === 'stock.xueqiu.com') {
    if (mode === 'sina' || mode === 'sinaDown') res.statusCode = 500;
    else {
      const requested = (u.searchParams.get('symbol') || '').split(',').filter(Boolean);
      const data = requested
        .filter(sym => mode !== 'no985' || sym !== 'SH000985')
        .filter(sym => XUEQIU_VALUES[sym])
        .map(sym => ({
          symbol: sym, current: XUEQIU_VALUES[sym].current, percent: XUEQIU_VALUES[sym].percent,
          timestamp: Date.parse(at('10:05:00')),
        }));
      body = JSON.stringify({ data });
    }
  } else if (u.hostname === 'hq.sinajs.cn') {
    const requested = u.pathname.replace(/^\/list=/, '').split(',').filter(Boolean);
    body = requested.map(sym => {
      if (sym === 'sh600519') return sinaRow(sym, '贵州茅台', 1486.4, 1521.99);
      if (sym === 'sz000001') return sinaRow(sym, '平安银行', 11.78, 11.75);
      if (sym === 'sh000001') return sinaRow(sym, '上证指数', 3616.0424, 3615.5273);
      if (sym === 'sh000985') return 'var hq_str_sh000985=",0.0000,0.0000,0.0000,0.0000,0.0000,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,2026-12-18,09:00:00,00,";';
      if (sym === 'sh113575') return 'var hq_str_sh113575="东时转债,81.438,81.438,0.000,81.438,81.438,81.438,81.438,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,2026-12-18,09:00:00,00,";';
      if (sym === 'sz128044') return sinaRow(sym, '岭南转债', 71.372, 71.372);
      if (sym === 'sh510300') return sinaRow(sym, '沪深300ETF', 4.069, 4.07);
      if (sym === 'sz161725') return sinaRow(sym, '白酒基金', 0.609, 0.612);
      if (sym === 'sh508000') return sinaRow(sym, '张江REIT', 1.576, 1.562);
      if (sym === 'sh136000') return sinaRow(sym, '信用债测试', 100, 100.5);
      return '';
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

async function run() {
  const originalGet = https.get;
  const originalFetch = global.fetch;
  const originalQuery = pool.query, originalConnect = pool.connect;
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

    const stock = await ensureInstrument(db, { canonical: '600519.SH', name: '贵州茅台', assetClass: 'stock', market: 'CN', exchange: 'SSE' });
    await ensureTencentIdentifier(db, stock, 'sh600519');
    const pingan = await ensureInstrument(db, { canonical: '000001.SZ', name: '平安银行', assetClass: 'stock', market: 'CN', exchange: 'SZSE' });
    await ensureTencentIdentifier(db, pingan, 'sz000001');
    const bond = await ensureInstrument(db, { canonical: '113575.SH', name: '东时发债', assetClass: 'convertible_bond', market: 'CN', exchange: 'SSE' });
    await ensureTencentIdentifier(db, bond, 'sh113575');
    const bond2 = await ensureInstrument(db, { canonical: '128044.SZ', name: '岭南转债', assetClass: 'convertible_bond', market: 'CN', exchange: 'SZSE' });
    await ensureTencentIdentifier(db, bond2, 'sz128044');
    const etf = await ensureInstrument(db, { canonical: '510300.SH', name: '沪深300ETF', assetClass: 'fund', market: 'CN', exchange: 'SSE' });
    await ensureTencentIdentifier(db, etf, 'sh510300');
    const lof = await ensureInstrument(db, { canonical: '161725.SZ', name: '白酒基金', assetClass: 'fund', market: 'CN', exchange: 'SZSE' });
    await ensureTencentIdentifier(db, lof, 'sz161725');
    const reit = await ensureInstrument(db, { canonical: '508000.SH', name: '张江REIT', assetClass: 'fund', market: 'CN', exchange: 'SSE' });
    await ensureTencentIdentifier(db, reit, 'sh508000');
    const creditBond = await ensureInstrument(db, { canonical: '136000.SH', name: '信用债测试', assetClass: 'bond', market: 'CN', exchange: 'SSE' });
    await ensureTencentIdentifier(db, creditBond, 'sh136000');
    await db.query("DELETE FROM market_quote_cache WHERE symbol IN ('sh600519','sz000001','sh000001','sh000985','sh113575','sz128044','sh510300','sz161725','sh508000','sh136000')");

    // 腾讯不可用：A 股个股由雪球补取（含科创板/创业板/北交所经同一规则）
    calls.length = 0; mode = 'down';
    const xueqiuQuotes = await readRealtimeQuotes({ codes: ['600519.SH', '000001.SZ', '113575.SH', '510300.SH', '161725.SZ', '508000.SH'], force: true });
    assert.equal(xueqiuQuotes.get('600519.SH')?.price, 1506, '腾讯失败时 600519.SH 由雪球补取');
    assert.equal(xueqiuQuotes.get('600519.SH')?.source, 'xueqiu');
    assert.equal(xueqiuQuotes.get('000001.SZ')?.price, 11.74, '腾讯失败时 000001.SZ 由雪球补取');
    assert.equal(xueqiuQuotes.get('113575.SH')?.price, 81.438, '腾讯失败时可转债由雪球补取，价格精度不变');
    assert.equal(xueqiuQuotes.get('113575.SH')?.source, 'xueqiu');
    assert.equal(xueqiuQuotes.get('510300.SH')?.price, 4.07, '腾讯失败时 ETF 由雪球补取');
    assert.equal(xueqiuQuotes.get('161725.SZ')?.price, 0.612, '腾讯失败时 LOF 由雪球补取');
    assert.equal(xueqiuQuotes.get('508000.SH')?.price, 1.562, '腾讯失败时 REIT 由雪球补取');
    const xueqiuCall = calls.find(u => u.hostname === 'stock.xueqiu.com');
    assert.ok(xueqiuCall, 'A 股缺失必须请求雪球备源');
    assert.equal(xueqiuCall.searchParams.get('symbol'), 'SH600519,SZ000001,SH113575,SH510300,SZ161725,SH508000', '雪球 A 股代码格式应为大写交易所前缀');

    // 腾讯延迟且雪球失败：新浪补取，涨跌幅按同一行昨收与现价计算；停牌转债新浪零值不得采用
    await db.query("DELETE FROM market_quote_cache WHERE symbol IN ('sh113575','sz128044','sh510300','sz161725','sh508000')");
    calls.length = 0; mode = 'sina';
    const sinaQuotes = await readRealtimeQuotes({ codes: ['600519.SH', '000001.SZ', '000001.SH', '113575.SH', '128044.SZ', '510300.SH', '161725.SZ', '508000.SH'], force: true });
    assert.equal(sinaQuotes.get('600519.SH')?.price, 1521.99, '雪球失败时 600519.SH 由新浪补取');
    assert.equal(sinaQuotes.get('600519.SH')?.change, 2.39, '新浪 A 股涨跌幅由同一行昨收与现价计算');
    assert.equal(sinaQuotes.get('000001.SZ')?.price, 11.75);
    assert.equal(sinaQuotes.get('000001.SZ')?.change, -0.25);
    assert.equal(sinaQuotes.get('000001.SH')?.price, 3615.5273, '境内指数由新浪备源补取');
    assert.equal(sinaQuotes.get('000001.SH')?.change, -0.01);
    assert.equal(sinaQuotes.get('113575.SH')?.source, 'tencent', '停牌转债新浪零值不得覆盖腾讯已有报价');
    assert.equal(sinaQuotes.get('113575.SH')?.price, 81.438, '停牌转债保留腾讯已有参考价');
    assert.equal(sinaQuotes.get('128044.SZ')?.price, 71.372, '正常转债由新浪补取');
    assert.equal(sinaQuotes.get('510300.SH')?.price, 4.07, 'ETF 由新浪补取');
    assert.equal(sinaQuotes.get('161725.SZ')?.price, 0.612, 'LOF 由新浪补取');
    assert.equal(sinaQuotes.get('508000.SH')?.price, 1.562, 'REIT 由新浪补取');
    assert.ok(sinaQuotes.get('600519.SH')?.source === 'sina');
    const sinaCall = calls.find(u => u.hostname === 'hq.sinajs.cn');
    assert.ok(sinaCall, '雪球失败必须请求新浪备源');
    assert.equal(sinaCall.pathname, '/list=sh600519,sz000001,sh000001,sh113575,sz128044,sh510300,sz161725,sh508000', '新浪 A 股/境内指数请求不得带 rt_ 前缀');

    // 腾讯不可用且雪球失败：新浪对停牌转债返回零值必须被拒绝，正常转债照常补取
    await db.query("DELETE FROM market_quote_cache WHERE symbol IN ('sh113575','sz128044')");
    calls.length = 0; mode = 'sinaDown';
    const haltedBond = await readRealtimeQuotes({ codes: ['113575.SH', '128044.SZ'], force: true });
    assert.equal(haltedBond.has('113575.SH'), false, '停牌转债新浪零值不得作为有效报价');
    assert.equal(haltedBond.get('128044.SZ')?.price, 71.372, '同批正常转债不受停牌零值影响');
    assert.equal(haltedBond.get('128044.SZ')?.source, 'sina');

    // 中证全指新浪返回空名零值：不得采用无效行
    calls.length = 0; mode = 'no985';
    const invalid = await readRealtimeQuotes({ codes: ['000985.CSI'], force: true });
    assert.equal(invalid.has('000985'), false, '新浪中证全指空名零值不得作为有效报价');
    assert.equal(invalid.has('000985.CSI'), false, '新浪中证全指空名零值不得作为有效报价');
    assert.equal(invalid.size, 0);
    const sina985 = calls.find(u => u.hostname === 'hq.sinajs.cn');
    assert.ok(sina985 && /sh000985/.test(sina985.pathname), '中证全指必须经过新浪有效覆盖判断');

    // 未准入品种（信用债）不在本轮 CN 备源范围，不得改变来源
    calls.length = 0; mode = 'down';
    const creditQuotes = await readRealtimeQuotes({ codes: ['136000.SH'], force: true });
    assert.equal(calls.some(u => u.hostname === 'stock.xueqiu.com' || u.hostname === 'hq.sinajs.cn'), false,
      '未准入的信用债不得触发本轮 A 股备源');
    assert.equal(creditQuotes.size, 0, '腾讯不可用时未准入品种保留缺失');

    console.log('PASS A股个股/境内指数/可转债/ETF/LOF/REITs 备源、无效行与零值排除及未准入品种边界');
  } finally {
    mock.timers.reset();
    https.get = originalGet;
    global.fetch = originalFetch;
    pool.query = originalQuery;
    pool.connect = originalConnect;
    await db.query('ROLLBACK');
    db.release();
  }
}

run().catch(err => { console.error(err); process.exitCode = 1; }).finally(() => pool.end());

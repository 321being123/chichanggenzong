'use strict';
// Q03 港股三项指数（HSI/HSCEI/HSTECH）身份与实时源回归：
// 实时传输使用腾讯 r_hk 前缀；普通源/实时源并存时保留较新报价；
// 腾讯延迟或缺失时依次由雪球、新浪补取，普通读取零外采。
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
let mode = 'normal';

function line(wireSymbol, code, price, clock, change = '0') {
  const f = Array(33).fill('');
  f[1] = 'name-' + code;
  f[2] = code;
  f[3] = String(price);
  f[4] = String(Number(price) - 1);
  f[30] = date.replaceAll('-', '/') + ' ' + clock;
  f[32] = change;
  return 'v_' + wireSymbol + '="' + f.join('~') + '";\n';
}

function httpStub(url, _options, callback) {
  const req = new EventEmitter();
  const res = new EventEmitter();
  const u = new URL(url);
  calls.push(u);
  let body = '';
  res.statusCode = 200;
  if (u.hostname === 'qt.gtimg.cn') {
    if (mode === 'down') res.statusCode = 503;
    else {
      const clock = mode === 'normal' ? '10:03:00' : '09:40:00';
      body =
        line('r_hkHSI', 'HSI', mode === 'normal' ? 22058.14 : 22049.22, clock, '0.40') +
        line('r_hkHSCEI', 'HSCEI', 7534.53, clock, '0.20') +
        line('r_hkHSTECH', 'HSTECH', 3555.57, clock, '-0.50');
    }
  } else if (u.hostname === 'stock.xueqiu.com') {
    if (mode === 'sina') res.statusCode = 500;
    else body = JSON.stringify({
      data: [
        { symbol: 'HKHSI', current: 22060.5, percent: 0.51, timestamp: Date.parse(at('10:05:00')) },
        { symbol: 'HKHSCEI', current: 7535.2, percent: 0.21, timestamp: Date.parse(at('10:05:00')) },
        { symbol: 'HKHSTECH', current: 3556.1, percent: -0.49, timestamp: Date.parse(at('10:05:00')) },
      ],
    });
  } else if (u.hostname === 'hq.sinajs.cn' && mode !== 'down') {
    const row = 'HSI,恒生指数,22043.610,21872.670,22194.420,21961.400,21982.490,109.820,0.500,0.000,0.000,131500231.514,7887660322,0.000,0.000,28056.100,21714.370,' + date.replaceAll('-', '/') + ',10:05:10,,,,,#';
    body = `var hq_str_rt_hkHSI="${row}";`;
  }
  process.nextTick(() => { callback(res); res.emit('data', Buffer.from(body, 'utf8')); res.emit('end'); });
  return req;
}

async function run() {
  const originalGet = https.get;
  const originalFetch = global.fetch;
  const originalQuery = pool.query;
  const originalConnect = pool.connect;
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
    await db.query("DELETE FROM market_quote_cache WHERE symbol IN ('hkHSI','hkHSCEI','hkHSTECH')");

    // 实时源：三个指数逐一使用腾讯 r_hk 前缀，普通读取读缓存零外采
    calls.length = 0; mode = 'normal';
    const live = await readRealtimeQuotes({ codes: ['hkHSI', 'hkHSCEI', 'hkHSTECH'], force: true });
    assert.equal(live.get('HSI')?.price, 22058.14, '恒生指数应取腾讯实时源点位');
    assert.equal(live.get('HSCEI')?.price, 7534.53, '国企指数应取腾讯实时源点位');
    assert.equal(live.get('HSTECH')?.price, 3555.57, '恒生科技指数应取腾讯实时源点位');
    assert.equal(live.get('HSI')?.source, 'tencent');
    assert.equal(live.get('HSI')?.code, 'HSI', '指数标准代码不得被补零为 00HSI');
    assert.equal(calls[0].pathname, '/q=r_hkHSI,r_hkHSCEI,r_hkHSTECH', '三项港股指数必须同批使用 r_hk 实时前缀');

    const normalCalls = calls.length;
    const cached = await readRealtimeQuotes({ codes: ['hkHSI', 'hkHSCEI', 'hkHSTECH'] });
    assert.equal(cached.get('HSI')?.price, 22058.14, '普通读取应复用缓存实时点位');
    assert.equal(calls.length, normalCalls, '缓存新鲜时普通读取不得外采');

    // 腾讯延迟超过 15 分钟，强刷核对雪球（指数代码以 HKHSI 请求）
    calls.length = 0; mode = 'delayed';
    const fromXueqiu = await readRealtimeQuotes({ codes: ['hkHSI', 'hkHSCEI', 'hkHSTECH'], force: true });
    assert.equal(fromXueqiu.get('HSI')?.price, 22060.5, '腾讯延迟时恒生指数由雪球补取');
    assert.equal(fromXueqiu.get('HSI')?.source, 'xueqiu');
    assert.equal(fromXueqiu.get('HSCEI')?.price, 7535.2);
    assert.equal(fromXueqiu.get('HSTECH')?.price, 3556.1);
    const xueqiuCall = calls.find(u => u.hostname === 'stock.xueqiu.com');
    assert.ok(xueqiuCall, '腾讯延迟时必须请求雪球备源');
    assert.equal(xueqiuCall.searchParams.get('symbol'), 'HKHSI,HKHSCEI,HKHSTECH', '雪球指数请求应使用 HK 前缀大写简称');

    // 腾讯延迟且雪球失败，新浪 rt_hk 加指数简称兜底
    calls.length = 0; mode = 'sina';
    const fromSina = await readRealtimeQuotes({ codes: ['hkHSI'], force: true });
    assert.equal(fromSina.get('HSI')?.price, 21982.49, '雪球失败时恒生指数由新浪补取');
    assert.equal(fromSina.get('HSI')?.source, 'sina');
    assert.equal(fromSina.get('HSI')?.change, 0.5);
    const sinaCall = calls.find(u => u.hostname === 'hq.sinajs.cn');
    assert.ok(sinaCall, '雪球失败时必须请求新浪备源');
    assert.equal(sinaCall.pathname, '/list=rt_hkHSI', '新浪指数请求应使用 rt_hk 加指数简称');

    console.log('PASS Q03 港股三项指数实时源、腾讯延迟识别、雪球/新浪兜底与缓存读取');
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

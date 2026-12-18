'use strict';
// 行情来源监控汇总回归（方案 P2）：从真实 market_quote_cache 与 ops.external_circuits 聚合；
// 验证来源/市场/品种分组、报价到抓取时间差、旧缓存与旧报价、备源接管、日线缓存排除与熔断脱敏；
// 真实 PostgreSQL 事务内执行，事务内清空两张表后插入夹具，数据随回滚恢复。
const assert = require('node:assert/strict');
const { pool } = require('../db/connection');
const { getQuoteSourceMonitor, classifyVariety } = require('../application/quoteSourceMonitorService');

const date = '2026-12-18';
const now = new Date(`${date}T14:40:00+08:00`);

function row(source, symbol, code, market, price, quoteClock, fetchedClock) {
  return {
    source, symbol, code, market, price,
    quote_time: `${date}T${quoteClock}+08:00`,
    fetched_at: `${date}T${fetchedClock}+08:00`,
  };
}

async function run() {
  const originalQuery = pool.query;
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    let queue = Promise.resolve();
    pool.query = (...args) => {
      const result = queue.then(() => db.query(...args));
      queue = result.catch(() => {});
      return result;
    };

    await db.query('DELETE FROM market_quote_cache');
    await db.query('DELETE FROM ops.external_circuits');

    const rows = [
      row('tencent', 'sh600519', '600519', 'sh', 1521, '14:33:00', '14:33:05'),
      row('tencent', 'sz000001', '000001', 'sz', 11.74, '14:30:00', '14:30:06'),
      row('tencent', 'sz000700', '000700', 'sz', 17.77, '13:50:00', '13:50:03'),
      row('tencent', 'sh113575', '113575', 'sh', 81.438, '14:36:00', '14:36:04'),
      row('tencent', 'sh510300', '510300', 'sh', 4.07, '14:34:00', '14:34:05'),
      row('tencent', 'hk00700', '00700', 'hk', 340, '14:30:00', '14:30:03'),
      row('tencent', 'hkHSI', 'HSI', 'hk', 21993, '14:38:00', '14:38:02'),
      row('tencent', 'sh000001', '000001', 'sh', 3616, '14:38:00', '14:38:01'),
      row('xueqiu', 'sh600519', '600519', 'sh', 1521, '14:39:00', '14:39:01'),
      row('sina', 'sz128044', '128044', 'sz', 71.372, '14:35:00', '14:39:30'),
      row('tushare_daily', 'sh600519', '600519', 'sh', 1520, '14:00:00', '14:00:02'),
    ];
    for (const item of rows) {
      await db.query(
        `INSERT INTO market_quote_cache(symbol, source, code, market, name, price, change_pct, quote_time, fetched_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [item.symbol, item.source, item.code, item.market, 'test-' + item.code, item.price, 0, item.quote_time, item.fetched_at],
      );
    }
    await db.query(
      `INSERT INTO ops.external_circuits(source, api_name, token_fingerprint, state, error_code, error_type, detail, opened_at, recover_at)
       VALUES ('quote-monitor-test','quote','secret-fingerprint','open','RATE_LIMIT','rate_limit','test detail',now(), now() + interval '1 hour')`,
    );

    assert.equal(classifyVariety({ symbol: 'hkHSI', code: 'HSI' }), 'hk_index');
    assert.equal(classifyVariety({ symbol: 'sh000001', code: '000001' }), 'cn_index');
    assert.equal(classifyVariety({ symbol: 'sh113575', code: '113575' }), 'convertible_bond');
    assert.equal(classifyVariety({ symbol: 'sh510300', code: '510300' }), 'fund_etf');

    const result = await getQuoteSourceMonitor({ now });
    const find = (source, market, variety) => result.groups.find(g => g.source === source && g.market === market && g.variety === variety);

    const tencentSz = find('tencent', 'sz', 'stock');
    assert.ok(tencentSz, '腾讯深市股票分组存在');
    assert.equal(tencentSz.securities, 2, '深市股票两只（含旧缓存）');
    assert.equal(tencentSz.takeover, false);
    assert.equal(tencentSz.lagSeconds.max, 6, '报价到抓取最大时间差 6 秒');
    assert.equal(tencentSz.lagSeconds.median, 4.5, '中位时间差 4.5 秒');
    assert.equal(tencentSz.staleFetchCount, 1, '13:50 抓取的那只归为旧缓存（>30 分钟）');
    assert.equal(tencentSz.agedQuoteCount, 1, '13:50 报价的那只归为旧报价（>15 分钟）');

    const tencentSh = find('tencent', 'sh', 'stock');
    assert.equal(tencentSh.securities, 1);
    assert.equal(tencentSh.lagSeconds.median, 5);

    assert.equal(find('tencent', 'hk', 'hk_index').securities, 1, '港股指数单独分品种');
    assert.equal(find('tencent', 'hk', 'hk_stock').securities, 1, '港股个股单独分品种');
    assert.equal(find('tencent', 'sh', 'cn_index').securities, 1, '境内指数不与同码股票混组');
    assert.equal(find('tencent', 'sh', 'convertible_bond').securities, 1);
    assert.equal(find('tencent', 'sh', 'fund_etf').securities, 1);

    const xueqiu = find('xueqiu', 'sh', 'stock');
    assert.equal(xueqiu.takeover, true, '备源来源标记为接管');
    assert.equal(xueqiu.lagSeconds.median, 1);

    const sinaBond = find('sina', 'sz', 'convertible_bond');
    assert.equal(sinaBond.lagSeconds.median, 270);
    assert.equal(result.summary.tencentSecurities, 8, '腾讯 8 条实时缓存');
    assert.equal(result.summary.backupSecurities, 2, '备源 2 条实时缓存');

    assert.equal(result.groups.some(g => g.source === 'tushare_daily'), false, '日线缓存不计入实时来源监控');
    assert.equal(result.circuits.length, 1);
    assert.equal(result.circuits[0].status, 'open');
    assert.equal(JSON.stringify(result).includes('secret-fingerprint'), false, '监控输出不得包含凭据指纹');
    assert.equal(result.unavailableMetrics.find(m => m.key === 'effectiveCoverage')?.available, false);
    assert.equal(result.thresholds.staleFetchSeconds, 1800);
    assert.equal(result.thresholds.quoteAgeSeconds, 900);
    assert.ok(result.marketPhases === null || typeof result.marketPhases === 'object');

    console.log('PASS 行情来源监控：来源/市场/品种分组、时间差、旧缓存与备源接管、熔断脱敏');
  } finally {
    pool.query = originalQuery;
    await db.query('ROLLBACK');
    db.release();
  }
}

run().catch(err => { console.error(err); process.exitCode = 1; }).finally(() => pool.end());

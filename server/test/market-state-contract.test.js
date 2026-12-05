'use strict';
// 市场状态返回结构契约（2026-12-05，常见指数实时链路事故的通用防线）。
// 事故：marketCycleIndicesService 把 getCurrentMarketStates() 的 { markets: { CN, HK } } 当平铺 { CN, HK } 读，
// 单元测试用手写平铺对象全部通过，生产实时链路却从未触发。本文件把契约固定为三层：
//   1) 生产者：真实 getCurrentMarketStates() 的结构（只替身数据库连接，不改业务代码路径）；
//   2) 消费者静态门禁：server 中任何调用 getCurrentMarketStates() 的文件都必须经 .markets 或
//      normalizeMarketStates 取值；前端快照 marketStateSnapshot 只能经 .markets 读市场；
//   3) 消费者行为：把真实生产者输出（不是手写对象）喂给常见指数服务，开盘时必须发起实时行情读取。
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const SERVER = path.join(ROOT, 'server');

function stub(rel, exportsObj) {
  const id = require.resolve(path.join(SERVER, rel));
  require.cache[id] = { id, filename: id, loaded: true, exports: exportsObj };
}

// 只替身数据库连接：港股交易日历查询返回固定的开市日，A 股走本地节假日规则。
const hkCalendarQueries = [];
stub('db/connection.js', {
  pool: {
    query: async (sql, params) => {
      hkCalendarQueries.push({ sql, params });
      const dates = (params && params[0]) || [];
      return {
        rows: dates.map(date => ({
          trade_date: date,
          is_open: !['2026-12-05', '2026-12-06'].includes(date),
          source_code: 'contract_test',
          raw_payload: {},
        })),
      };
    },
  },
});

const realMarketState = require('../services/marketState');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.error(`  ✗ ${name}: ${e.stack || e.message}`); }
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'test') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

const STATE_KEYS = ['market', 'businessDate', 'status', 'time', 'isOpen', 'isTradingNow', 'isAfterMarketClose'];

(async () => {
  console.log('=== 市场状态返回结构契约 ===');

  await test('生产者：getCurrentMarketStates 固定返回 { businessDate, time, markets: { CN, HK } }', async () => {
    // 2026-12-03 10:05（上海）为 A/H 交易时段
    const states = await realMarketState.getCurrentMarketStates(new Date('2026-12-03T02:05:00Z'));
    assert.deepStrictEqual(Object.keys(states).sort(), ['businessDate', 'markets', 'time']);
    assert.strictEqual(states.businessDate, '2026-12-03');
    assert.strictEqual(states.time, '10:05');
    assert.strictEqual(states.CN, undefined, '顶层不得出现 CN：消费者必须经 markets 取值');
    assert.strictEqual(states.HK, undefined, '顶层不得出现 HK：消费者必须经 markets 取值');
    for (const market of ['CN', 'HK']) {
      const item = states.markets[market];
      assert.ok(item, `markets.${market} 必须存在`);
      for (const key of STATE_KEYS) assert.ok(key in item, `markets.${market}.${key} 必须存在`);
      assert.strictEqual(item.market, market);
      assert.strictEqual(item.status, 'open');
      assert.strictEqual(item.isTradingNow, true);
    }
    const weekend = await realMarketState.getCurrentMarketStates(new Date('2026-12-04T16:20:00Z'));
    assert.strictEqual(weekend.businessDate, '2026-12-05');
    assert.strictEqual(weekend.markets.CN.status, 'closed');
    assert.strictEqual(weekend.markets.HK.status, 'closed');
  });

  await test('消费者静态门禁：调用 getCurrentMarketStates() 的服务端文件必须经 markets 拆包', () => {
    const PRODUCER = path.join(SERVER, 'services', 'marketState.js');
    // 原样透传给前端、不读取市场字段的出口；新增透传点需在此显式登记并说明。
    const PASS_THROUGH = new Set([path.join(SERVER, 'routes', 'market.js')]);
    const offenders = [];
    const consumers = [];
    for (const file of walk(SERVER)) {
      if (file === PRODUCER) continue;
      const src = fs.readFileSync(file, 'utf8');
      if (!/getCurrentMarketStates\s*\(/.test(src)) continue;
      consumers.push(path.relative(ROOT, file));
      if (PASS_THROUGH.has(file)) {
        assert.match(src, /res\.json\(\s*await\s+getCurrentMarketStates\(\)\s*\)/, `${path.relative(ROOT, file)} 登记为透传，只允许原样返回`);
        continue;
      }
      if (!/\.markets\b|normalizeMarketStates\s*\(/.test(src)) offenders.push(path.relative(ROOT, file));
    }
    assert.ok(consumers.includes(path.join('server', 'services', 'marketCycleIndicesService.js')), '常见指数服务应在消费者清单中');
    assert.deepStrictEqual(offenders, [], `以下文件调用 getCurrentMarketStates() 却未经 markets 拆包：${offenders.join('、')}`);
  });

  await test('消费者静态门禁：前端 marketStateSnapshot 只能经 .markets 读取市场', () => {
    const offenders = [];
    for (const file of walk(path.join(ROOT, 'public', 'js'))) {
      const src = fs.readFileSync(file, 'utf8');
      if (/marketStateSnapshot\s*(?:\.\s*(?:CN|HK)\b|\[\s*['"](?:CN|HK)['"]\s*\])/.test(src)) offenders.push(path.relative(ROOT, file));
    }
    assert.deepStrictEqual(offenders, [], `前端直接按顶层市场键读快照：${offenders.join('、')}`);
  });

  await test('消费者行为：真实生产者输出驱动常见指数服务，开盘必须请求实时行情', async () => {
    const calls = [];
    stub('services/marketState.js', {
      ...realMarketState,
      // 用真实实现生成结构，只固定时刻（交易时段 10:05），不手写状态对象
      getCurrentMarketStates: () => realMarketState.getCurrentMarketStates(new Date('2026-12-03T02:05:00Z')),
    });
    stub('repositories/marketStrategyRepository.js', {
      readAllIndicesHistory: async () => [{ index_code: '000001.SH', date: '2026-12-02', close: 100, pe: 10, pb: 1 }],
      readIndicesWatermark: async () => ({ latest_date: '2026-12-02', latest_ingested: 'x' }),
    });
    stub('dataAccess/marketDatasets.js', {
      readRealtimeQuotes: async (args) => {
        calls.push(args);
        return new Map([['000001.SH', { price: 101, change: 1, quote_time: '2026-12-03T10:05:00+08:00' }]]);
      },
    });
    delete require.cache[require.resolve('../services/marketCycleIndicesService')];
    const svc = require('../services/marketCycleIndicesService');
    const overview = await svc.getIndicesOverview();
    assert.ok(calls.some(c => !c.cacheOnly), '开盘时必须发起实时行情读取');
    assert.strictEqual(overview.marketOpen, true);
    assert.strictEqual(overview.hasRealtime, true);
    assert.match(await svc.getWatermarkVersion(), /\|rt\|/, '开盘 ETag 必须进入实时分钟桶');
  });

  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  if (failed) process.exit(1);
})();

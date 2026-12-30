// @test-tier: integration
// 真实隔离库（portfolio_test）回归：验证 F-01 / F-02 熔断主动探测与真实 ops.external_circuits 状态一致。
'use strict';

const assert = require('assert');
const https = require('https');
const { EventEmitter } = require('events');
const { pool } = require('../db/connection');
const { tokenFingerprint, readCircuitState, resetExternalCallGuard } = require('../services/externalCallGuard');
const { probeExpiredCircuits } = require('../services/circuitRecoveryProbe');
const { readTushareHealth } = require('../services/externalApiConfig');

const TS_TOKEN = 'test-ts-probe-token-20261230';
const TS_FP = tokenFingerprint(TS_TOKEN);
const LX_TOKEN = 'test-lx-probe-token-20261230';
const LX_FP = tokenFingerprint(LX_TOKEN);

async function test(name, fn) {
  await fn();
  console.log(`  [pass] ${name}`);
}

async function seedOpenCircuit(source, apiName, fp, recoverMinutesAgo = 5) {
  await pool.query(
    `INSERT INTO ops.external_circuits
       (source, api_name, token_fingerprint, state, recover_at, probe_in_flight, error_code, error_type, detail, consecutive_rate_limit_count, last_success_at)
     VALUES ($1, $2, $3, 'open', now() - ($4::int * interval '1 minute'), false, 'RATE_LIMIT', 'rate_limit', 'test seed', 1, NULL)
     ON CONFLICT (source, api_name, token_fingerprint) DO UPDATE SET
       state='open', recover_at=EXCLUDED.recover_at, probe_in_flight=false, probe_owner=NULL,
       probe_token=NULL, probe_lease_until=NULL, error_code='RATE_LIMIT', error_type='rate_limit',
       consecutive_rate_limit_count=1, last_success_at=NULL, updated_at=now()`,
    [source, apiName, fp, recoverMinutesAgo]
  );
}

async function cleanup() {
  await pool.query(
    `DELETE FROM ops.external_circuits WHERE token_fingerprint = ANY($1::text[])`,
    [[TS_FP, LX_FP]]
  );
}

(async () => {
  console.log('=== 2026-12-30 F-01/F-02 真实数据库熔断恢复回归 ===');
  const origFetch = global.fetch;
  try {
    await cleanup();
    resetExternalCallGuard();

    await test('F-01 DB：tushare daily 有效数据恢复后数据库确实变为 closed 且写入 last_success_at', async () => {
      await seedOpenCircuit('tushare', 'daily', TS_FP);
      const res = await probeExpiredCircuits({
        force: true,
        deps: {
          loadExpiredOpenCircuits: async () => [
            { source: 'tushare', api_name: 'daily', token_fingerprint: TS_FP, state: 'open' },
          ],
          getProviderRuntime: async () => ({ primary: TS_TOKEN, backup: '' }),
          readTushareHealth: async () => ({
            latency_ms: 12,
            data_count: 1,
            returned_data: { fields: ['ts_code', 'trade_date', 'close'], items: [['000001.SZ', '20200102', 16.87]] },
            api_name: 'daily',
          }),
        },
      });
      assert.strictEqual(res.recovered, 1);
      const row = await readCircuitState('tushare', 'daily', TS_FP);
      assert.strictEqual(row.state, 'closed');
      assert.ok(row.last_success_at, '恢复后必须写入 last_success_at');
    });

    await test('F-01 DB：tushare daily 空数组或 data:null 时数据库必须保持 open', async () => {
      await seedOpenCircuit('tushare', 'daily', TS_FP);
      const emptyRes = await probeExpiredCircuits({
        force: true,
        deps: {
          loadExpiredOpenCircuits: async () => [
            { source: 'tushare', api_name: 'daily', token_fingerprint: TS_FP, state: 'open' },
          ],
          getProviderRuntime: async () => ({ primary: TS_TOKEN, backup: '' }),
          readTushareHealth: async () => ({
            latency_ms: 10, data_count: 0,
            returned_data: { fields: ['ts_code', 'trade_date', 'close'], items: [] },
            api_name: 'daily',
          }),
        },
      });
      assert.strictEqual(emptyRes.recovered, 0);
      assert.strictEqual(emptyRes.failed, 1);
      const row1 = await readCircuitState('tushare', 'daily', TS_FP);
      assert.strictEqual(row1.state, 'open', '空数组不得关闭熔断');
      assert.strictEqual(row1.last_success_at, null);

      await seedOpenCircuit('tushare', 'daily', TS_FP);
      const nullRes = await probeExpiredCircuits({
        force: true,
        deps: {
          loadExpiredOpenCircuits: async () => [
            { source: 'tushare', api_name: 'daily', token_fingerprint: TS_FP, state: 'open' },
          ],
          getProviderRuntime: async () => ({ primary: TS_TOKEN, backup: '' }),
          readTushareHealth: async () => ({ latency_ms: 10, data_count: 0, returned_data: null, api_name: 'daily' }),
        },
      });
      assert.strictEqual(nullRes.recovered, 0);
      const row2 = await readCircuitState('tushare', 'daily', TS_FP);
      assert.strictEqual(row2.state, 'open', 'data:null 不得关闭熔断');
    });

    await test('F-01 DB：未登记探针的 suspend_d 必须跳过且数据库保持 open', async () => {
      await seedOpenCircuit('tushare', 'suspend_d', TS_FP);
      const res = await probeExpiredCircuits({
        force: true,
        deps: {
          loadExpiredOpenCircuits: async () => [
            { source: 'tushare', api_name: 'suspend_d', token_fingerprint: TS_FP, state: 'open' },
          ],
          getProviderRuntime: async () => ({ primary: TS_TOKEN, backup: '' }),
          readTushareHealth: async () => { throw new Error('不得调用'); },
        },
      });
      assert.strictEqual(res.skipped, 1);
      const row = await readCircuitState('tushare', 'suspend_d', TS_FP);
      assert.strictEqual(row.state, 'open', '未登记探针的接口不得被误关闭');
    });

    await test('F-08 DB：真实 HTTP 返回 Tushare 40203 限频时准确归类 RATE_LIMIT 并递增退避计数', async () => {
      await seedOpenCircuit('tushare', 'daily', TS_FP);
      const origRequest = https.request;
      https.request = (url, opts, cb) => {
        const req = new EventEmitter();
        req.write = () => {};
        req.destroy = () => {};
        req.end = () => {
          const res = new EventEmitter();
          res.statusCode = 200;
          res.setEncoding = () => {};
          cb(res);
          process.nextTick(() => {
            res.emit('data', JSON.stringify({ code: 40203, msg: '抱歉，您每分钟最多访问该接口500次' }));
            res.emit('end');
          });
        };
        return req;
      };
      try {
        const res = await probeExpiredCircuits({
          force: true,
          deps: {
            loadExpiredOpenCircuits: async () => [
              { source: 'tushare', api_name: 'daily', token_fingerprint: TS_FP, state: 'open' },
            ],
            getProviderRuntime: async () => ({ primary: TS_TOKEN, backup: '' }),
            readTushareHealth,
          },
        });
        assert.strictEqual(res.recovered, 0);
        assert.strictEqual(res.failed, 1);
        assert.strictEqual(res.results[0].code, 'RATE_LIMIT', `40203 应归类为 RATE_LIMIT，实际=${res.results[0].code}`);
        const row = await readCircuitState('tushare', 'daily', TS_FP);
        assert.strictEqual(row.state, 'open');
        assert.strictEqual(row.probe_in_flight, false);
        assert.strictEqual(Number(row.consecutive_rate_limit_count), 2, '再次限频必须递增退避计数');
        assert.ok(new Date(row.recover_at).getTime() > Date.now(), '退避 recover_at 必须位于未来');
      } finally {
        https.request = origRequest;
      }
    });

    await test('F-02 DB：理杏仁 cn.company.profile 有效响应真正关闭原熔断且不波及兄弟接口', async () => {
      const lxSrc = 'lixinger_official:cn.company.profile';
      const siblingSrc = 'lixinger_official:cn.company.fundamental.non_financial';
      await seedOpenCircuit(lxSrc, '*', LX_FP);
      await seedOpenCircuit(siblingSrc, '*', LX_FP);
      const origLxToken = process.env.LIXINGER_TOKEN;
      process.env.LIXINGER_TOKEN = LX_TOKEN;
      const lixingerOfficial = require('../services/lixingerOfficial');
      try {
        const res = await probeExpiredCircuits({
          force: true,
          deps: {
            lixingerToken: LX_TOKEN,
            loadExpiredOpenCircuits: async () => [
              { source: lxSrc, api_name: '*', token_fingerprint: LX_FP, state: 'open' },
            ],
            callLixingerEndpoint: (key, params, opts) => lixingerOfficial.callEndpoint(key, params, {
              ...opts,
              fetch: async () => ({
                ok: true,
                status: 200,
                text: async () => JSON.stringify({ code: 1, message: 'success', data: [{ stockCode: '600519', companyName: '贵州茅台' }] }),
              }),
            }),
          },
        });
        assert.strictEqual(res.recovered, 1, `理杏仁有效响应应恢复: ${JSON.stringify(res)}`);
        const row = await readCircuitState(lxSrc, '*', LX_FP);
        assert.strictEqual(row.state, 'closed', '数据库原记录必须真正关闭');
        assert.ok(row.last_success_at, '数据库必须写入 last_success_at');
        const sibling = await readCircuitState(siblingSrc, '*', LX_FP);
        assert.strictEqual(sibling.state, 'open', '兄弟接口不得被误关闭');

        // 再测空响应：必须保持 open
        await seedOpenCircuit(lxSrc, '*', LX_FP);
        const emptyRes = await probeExpiredCircuits({
          force: true,
          deps: {
            lixingerToken: LX_TOKEN,
            loadExpiredOpenCircuits: async () => [
              { source: lxSrc, api_name: '*', token_fingerprint: LX_FP, state: 'open' },
            ],
            callLixingerEndpoint: (key, params, opts) => lixingerOfficial.callEndpoint(key, params, {
              ...opts,
              fetch: async () => ({
                ok: true,
                status: 200,
                text: async () => JSON.stringify({ code: 1, message: 'success', data: [] }),
              }),
            }),
          },
        });
        assert.strictEqual(emptyRes.recovered, 0, `emptyRes=${JSON.stringify(emptyRes)}`);
        assert.strictEqual(emptyRes.failed, 1, `emptyRes=${JSON.stringify(emptyRes)}`);
        const stillOpen = await readCircuitState(lxSrc, '*', LX_FP);
        assert.strictEqual(stillOpen.state, 'open', '理杏仁空响应不得关闭熔断');
      } finally {
        if (origLxToken === undefined) delete process.env.LIXINGER_TOKEN;
        else process.env.LIXINGER_TOKEN = origLxToken;
      }
    });

    console.log('=== 全部通过 ===');
  } finally {
    global.fetch = origFetch;
    await cleanup().catch(() => {});
    await pool.end().catch(() => {});
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

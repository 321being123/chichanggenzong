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

    await test('F-01 DB：tushare daily 空数组、data:null、全null、close=null、股票日期不匹配、close=-1 均保持 open', async () => {
      const badPayloads = [
        { name: '空数组', data_count: 0, returned_data: { fields: ['ts_code', 'trade_date', 'close'], items: [] } },
        { name: 'data:null', data_count: 0, returned_data: null },
        { name: '全null', data_count: 1, returned_data: { fields: ['ts_code', 'trade_date', 'close'], items: [[null, null, null]] } },
        { name: 'close=null', data_count: 1, returned_data: { fields: ['ts_code', 'trade_date', 'close'], items: [['000001.SZ', '20200102', null]] } },
        { name: '代码日期不匹配', data_count: 1, returned_data: { fields: ['ts_code', 'trade_date', 'close'], items: [['600519.SH', '20250102', 1500]] } },
        { name: 'close=-1', data_count: 1, returned_data: { fields: ['ts_code', 'trade_date', 'close'], items: [['000001.SZ', '20200102', -1]] } },
      ];
      for (const sample of badPayloads) {
        await seedOpenCircuit('tushare', 'daily', TS_FP);
        const res = await probeExpiredCircuits({
          force: true,
          deps: {
            loadExpiredOpenCircuits: async () => [
              { source: 'tushare', api_name: 'daily', token_fingerprint: TS_FP, state: 'open' },
            ],
            getProviderRuntime: async () => ({ primary: TS_TOKEN, backup: '' }),
            readTushareHealth: async () => ({ latency_ms: 10, data_count: sample.data_count, returned_data: sample.returned_data, api_name: 'daily' }),
          },
        });
        assert.strictEqual(res.recovered, 0, `${sample.name} 不得恢复`);
        assert.strictEqual(res.failed, 1, `${sample.name} 应记 failed`);
        const row = await readCircuitState('tushare', 'daily', TS_FP);
        assert.strictEqual(row.state, 'open', `${sample.name} 不得关闭熔断`);
        assert.strictEqual(row.last_success_at, null, `${sample.name} 不得写入成功时间`);
        assert.strictEqual(row.probe_in_flight, false, `${sample.name} 必须释放探测租约`);
      }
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

    await test('F-08 DB：真实 HTTP 返回 Tushare 40203 及纯文本/HTML/空正文 429 均归类 RATE_LIMIT 并递增退避计数', async () => {
      const origRequest = https.request;
      const cases = [
        { name: 'JSON 40203', statusCode: 200, body: JSON.stringify({ code: 40203, msg: '抱歉，您每分钟最多访问该接口500次' }) },
        { name: '纯文本 429', statusCode: 429, body: 'Too Many Requests' },
        { name: 'HTML 429', statusCode: 429, body: '<html><body>429 Rate Limit</body></html>' },
        { name: '空正文 429', statusCode: 429, body: '' },
      ];
      try {
        for (const c of cases) {
          await seedOpenCircuit('tushare', 'daily', TS_FP);
          https.request = (url, opts, cb) => {
            const req = new EventEmitter();
            req.write = () => {};
            req.destroy = () => {};
            req.end = () => {
              const res = new EventEmitter();
              res.statusCode = c.statusCode;
              res.setEncoding = () => {};
              cb(res);
              process.nextTick(() => {
                if (c.body) res.emit('data', c.body);
                res.emit('end');
              });
            };
            return req;
          };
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
          assert.strictEqual(res.recovered, 0, `${c.name} 不得恢复`);
          assert.strictEqual(res.failed, 1, `${c.name} 应失败`);
          assert.strictEqual(res.results[0].code, 'RATE_LIMIT', `${c.name} 应归类 RATE_LIMIT，实际=${res.results[0].code}`);
          const row = await readCircuitState('tushare', 'daily', TS_FP);
          assert.strictEqual(row.state, 'open', `${c.name} 保持 open`);
          assert.strictEqual(row.probe_in_flight, false, `${c.name} 释放 probe`);
          assert.strictEqual(Number(row.consecutive_rate_limit_count), 2, `${c.name} 退避计数递增`);
          assert.ok(new Date(row.recover_at).getTime() > Date.now(), `${c.name} recover_at 在未来`);
        }

        // 正常业务入口 tushare.js 收到纯文本 429 也必须归类 RATE_LIMIT 并递增计数
        await seedOpenCircuit('tushare', 'daily', TS_FP);
        const origTsToken = process.env.TUSHARE_TOKEN;
        const origBackupToken = process.env.TUSHARE_BACKUP_TOKEN;
        process.env.TUSHARE_TOKEN = TS_TOKEN;
        delete process.env.TUSHARE_BACKUP_TOKEN;
        const extApiCfg = require('../services/externalApiConfig');
        const origGetRuntime = extApiCfg.getProviderRuntime;
        extApiCfg.getProviderRuntime = async () => ({ provider: 'tushare', primary: TS_TOKEN, backup: '', mode: 'primary' });
        https.request = (url, opts, cb) => {
          const req = new EventEmitter();
          req.write = () => {};
          req.destroy = () => {};
          req.end = () => {
            const res = new EventEmitter();
            res.statusCode = 429;
            res.setEncoding = () => {};
            cb(res);
            process.nextTick(() => {
              res.emit('data', 'Too Many Requests');
              res.emit('end');
            });
          };
          return req;
        };
        try {
          delete require.cache[require.resolve('../services/tushare')];
          const tushare = require('../services/tushare');
          await assert.rejects(
            () => tushare.tushareQuery('daily', { ts_code: '000001.SZ' }, 'ts_code,trade_date,close'),
            (err) => err && err.code === 'RATE_LIMIT'
          );
          const row = await readCircuitState('tushare', 'daily', TS_FP);
          assert.strictEqual(row.state, 'open');
          assert.strictEqual(Number(row.consecutive_rate_limit_count), 2, '业务入口纯文本 429 必须递增退避计数');
        } finally {
          extApiCfg.getProviderRuntime = origGetRuntime;
          if (origTsToken === undefined) delete process.env.TUSHARE_TOKEN;
          else process.env.TUSHARE_TOKEN = origTsToken;
          if (origBackupToken === undefined) delete process.env.TUSHARE_BACKUP_TOKEN;
          else process.env.TUSHARE_BACKUP_TOKEN = origBackupToken;
        }
      } finally {
        https.request = origRequest;
      }
    });

    await test('F-02 DB：理杏仁空对象/错股/空指标保持 open；policy_missing 必须回滚释放 probe_in_flight', async () => {
      const nfSrc = 'lixinger_official:cn.company.fundamental.non_financial';
      const pfSrc = 'lixinger_official:cn.company.profile';
      const origLxToken = process.env.LIXINGER_TOKEN;
      process.env.LIXINGER_TOKEN = LX_TOKEN;
      const lixingerOfficial = require('../services/lixingerOfficial');
      const { consumeExternalCall } = require('../services/externalCallGuard');
      try {
        for (const badRows of [[{}], [{ stockCode: '000001', pe_ttm: null }], [{ stockCode: '000001', pe_ttm: 20 }]]) {
          await seedOpenCircuit(nfSrc, '*', LX_FP);
          const r = await probeExpiredCircuits({
            force: true,
            deps: {
              lixingerToken: LX_TOKEN,
              loadExpiredOpenCircuits: async () => [{ source: nfSrc, api_name: '*', token_fingerprint: LX_FP, state: 'open' }],
              callLixingerEndpoint: (key, params, opts) => lixingerOfficial.callEndpoint(key, params, {
                ...opts,
                fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ code: 1, message: 'success', data: badRows }) }),
              }),
            },
          });
          assert.strictEqual(r.recovered, 0, `非金融基本面无效样本 ${JSON.stringify(badRows)} 不得恢复`);
          const row = await readCircuitState(nfSrc, '*', LX_FP);
          assert.strictEqual(row.state, 'open');
          assert.strictEqual(row.last_success_at, null);
        }

        // profile 股票不匹配保持 open
        await seedOpenCircuit(pfSrc, '*', LX_FP);
        const badPf = await probeExpiredCircuits({
          force: true,
          deps: {
            lixingerToken: LX_TOKEN,
            loadExpiredOpenCircuits: async () => [{ source: pfSrc, api_name: '*', token_fingerprint: LX_FP, state: 'open' }],
            callLixingerEndpoint: (key, params, opts) => lixingerOfficial.callEndpoint(key, params, {
              ...opts,
              fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ code: 1, message: 'success', data: [{ stockCode: '000001', companyName: '平安银行' }] }) }),
            }),
          },
        });
        assert.strictEqual(badPf.recovered, 0, 'profile 股票不匹配不得恢复');
        assert.strictEqual((await readCircuitState(pfSrc, '*', LX_FP)).state, 'open');

        // policy_missing 时必须回滚事务，不得遗留 probe_in_flight=true
        const fakeSrc = 'unconfigured_policy_src_20261230';
        await seedOpenCircuit(fakeSrc, '*', LX_FP);
        await assert.rejects(
          () => consumeExternalCall(fakeSrc, 'probe', null, fakeSrc, { apiName: '*', tokenFingerprint: LX_FP }),
          (err) => err && err.code === 'POLICY_NOT_CONFIGURED'
        );
        const afterUnconf = await readCircuitState(fakeSrc, '*', LX_FP);
        assert.strictEqual(afterUnconf.probe_in_flight, false, 'policy_missing 后不得遗留 probe_in_flight=true');
        await pool.query('DELETE FROM ops.external_circuits WHERE source=$1', [fakeSrc]);
      } finally {
        if (origLxToken === undefined) delete process.env.LIXINGER_TOKEN;
        else process.env.LIXINGER_TOKEN = origLxToken;
      }
    });

    await test('F-04 DB：后台更新港股交易日历后，getCalendarVersion/getIndicesOverview 立即失效旧缓存返回半日市', async () => {
      const testDate = '2026-12-31';
      const origRowRes = await pool.query(
        `SELECT exchange, trade_date::text AS trade_date, is_open, source_code, raw_payload, ingested_at
           FROM market.trade_calendar WHERE exchange='HKEX' AND trade_date=$1::date`,
        [testDate]
      );
      const origRow = origRowRes.rows[0] || null;
      const { invalidateMarketStateCache, getMarketState } = require('../services/marketState');
      const mci = require('../services/marketCycleIndicesService');
      try {
        mci.resetRefreshCooldownForTest();
        invalidateMarketStateCache({ market: 'HK', businessDate: testDate });
        await pool.query(
          `INSERT INTO market.trade_calendar (exchange, trade_date, is_open, source_code, raw_payload, ingested_at)
           VALUES ('HKEX', $1::date, true, 'hkex_official_schedule', '{"official_schedule":{"is_open":true,"session_type":"full_day","close_time":"16:10","source":"hkex_official_schedule"}}'::jsonb, '2026-12-30T01:00:00Z'::timestamptz)
           ON CONFLICT (exchange, trade_date) DO UPDATE SET
             is_open=true, source_code=EXCLUDED.source_code, raw_payload=EXCLUDED.raw_payload, ingested_at=EXCLUDED.ingested_at`,
          [testDate]
        );
        const v1 = await mci.getCalendarVersion({ today: '2026-12-30' });
        const s1 = await getMarketState({ market: 'HK', businessDate: testDate, time: '10:00' });
        assert.strictEqual(s1.sessionType, 'full_day');

        // 后台更新为半日市
        await pool.query(
          `UPDATE market.trade_calendar
              SET raw_payload='{"official_schedule":{"is_open":true,"session_type":"half_day","close_time":"12:10","source":"hkex_official_schedule"}}'::jsonb,
                  ingested_at='2026-12-30T02:00:00Z'::timestamptz
            WHERE exchange='HKEX' AND trade_date=$1::date`,
          [testDate]
        );
        const v2 = await mci.getCalendarVersion({ today: '2026-12-30' });
        assert.notStrictEqual(v1.hkSig, v2.hkSig, '更新港股日历后 hkSig 必须变化');
        const s2 = await getMarketState({ market: 'HK', businessDate: testDate, time: '10:00' });
        assert.strictEqual(s2.sessionType, 'half_day', 'hkSig 变化时必须同步失效进程内缓存，立即读到半日市');
      } finally {
        if (origRow) {
          await pool.query(
            `UPDATE market.trade_calendar SET is_open=$2, source_code=$3, raw_payload=$4, ingested_at=$5
              WHERE exchange='HKEX' AND trade_date=$1::date`,
            [testDate, origRow.is_open, origRow.source_code, origRow.raw_payload, origRow.ingested_at]
          );
        } else {
          await pool.query(`DELETE FROM market.trade_calendar WHERE exchange='HKEX' AND trade_date=$1::date`, [testDate]);
        }
        invalidateMarketStateCache({ market: 'HK', businessDate: testDate });
        mci.resetRefreshCooldownForTest();
      }
    });

    await test('F-09 DB：runNavReconcileJob 精确读取 GLOBAL 分区并通过 publishJobDatasets 门禁', async () => {
      const targetDate = '2098-06-15';
      const { runNavReconcileJob } = require('../jobs/navSnapshot');
      const { publishJobDatasets } = require('../services/datasetPartitionRegistry');
      const navReplayRepository = require('../repositories/navReplayRepository');
      const origUpsert = navReplayRepository.upsertReconcileState;
      const origReadState = navReplayRepository.readReconcileState;
      const origReadQ = navReplayRepository.readQuarantineRecord;
      navReplayRepository.upsertReconcileState = async () => {};
      navReplayRepository.readReconcileState = async () => null;
      navReplayRepository.readQuarantineRecord = async () => null;
      try {
        await pool.query(
          `INSERT INTO ops.dataset_partitions
             (dataset_code, scope_key, partition_key, status, data_as_of, published_at, is_stale, row_count, diagnostics)
           VALUES ('nav_snapshot', 'GLOBAL', $1::date, 'published', $1::date, now(), false, 7, '{"quality_status":"passed"}'::jsonb)
           ON CONFLICT (dataset_code, scope_key, partition_key) DO UPDATE SET
             status='published', is_stale=false, diagnostics='{"quality_status":"passed"}'::jsonb, published_at=now()`,
          [targetDate]
        );
        const result = await runNavReconcileJob({
          targetDate,
          listAccountsFn: async () => [],
          compareFn: async () => ({ ok: true, mismatches: [], checkedDays: 1, coveredDates: [targetDate] }),
        });
        assert.strictEqual(result.ok, true);
        assert.strictEqual(result.partitionPassed, true, '必须用 GLOBAL 作用域读到已发布的 nav_snapshot 分区');
        assert.deepStrictEqual(result.publishDatasetCodes, [], 'reconcile 必须显式返回 publishDatasetCodes: []');
        assert.strictEqual(result.stageComplete, true, 'reconcile 完成时必须返回 stageComplete: true');
        assert.strictEqual(result.stageCompletedKind, 'complete');
        const published = await publishJobDatasets('nav_snapshot', targetDate, result);
        assert.deepStrictEqual(published, [], 'publishJobDatasets 门禁校验必须放行');
      } finally {
        navReplayRepository.upsertReconcileState = origUpsert;
        navReplayRepository.readReconcileState = origReadState;
        navReplayRepository.readQuarantineRecord = origReadQ;
        await pool.query(`DELETE FROM ops.dataset_partitions WHERE dataset_code='nav_snapshot' AND scope_key='GLOBAL' AND partition_key=$1::date`, [targetDate]).catch(() => {});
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

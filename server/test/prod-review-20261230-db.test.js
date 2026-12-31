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

    await test('F-01 全 25 个 Tushare 接口双入口 100 组正负矩阵 + allowEmpty 空数组不得关闭熔断', async () => {
      const { TUSHARE_TEST_PROBES } = require('../services/externalApiConfig');
      const { validateTushareProbeResult } = require('../services/circuitRecoveryProbe');
      const { normalizeReturnedData } = require('../services/tushareHealthSource');
      const validSamples = {
        trade_cal: ['20200102', 1],
        stock_basic: ['000001.SZ', '平安银行', 'L'],
        daily: ['000001.SZ', '20200102', 16.87],
        daily_basic: ['000001.SZ', '20200102', 0.92, 32700000],
        adj_factor: ['000001.SZ', '20200102', 112.5],
        income: ['000001.SZ', '20200331', '20191231', 137958000000, 28195000000],
        income_vip: ['000001.SZ', '20200331', '20191231', 137958000000, 28195000000],
        balancesheet: ['000001.SZ', '20200331', '20191231', 3939070000000, 3626087000000],
        balancesheet_vip: ['000001.SZ', '20200331', '20191231', 3939070000000, 3626087000000],
        cashflow: ['000001.SZ', '20200331', '20191231', 5000000000],
        cashflow_vip: ['000001.SZ', '20200331', '20191231', 5000000000],
        fina_indicator: ['000001.SZ', '20200331', '20191231', 11.3, 0.8],
        fina_indicator_vip: ['000001.SZ', '20200331', '20191231', 11.3, 0.8],
        forecast: ['000001.SZ', '20210115', '20201231', '预增'],
        dividend: ['000001.SZ', '20200415', '20191231', '实施'],
        rt_min: ['000001.SZ', '2020-01-02 10:00:00', 16.88],
        new_share: ['002999.SZ', '新股测试', '20200102'],
        cb_basic: ['110000.SH', '测试转债', '600000.SH'],
        cb_daily: ['110000.SH', '20200102', 115.2],
        cb_issue: ['110000.SH', '20200102', 10.5],
        cb_price_chg: ['110000.SH', '20200102', '20200103', 10.0, 10.0, 9.8],
        index_daily: ['000300.SH', '20200102', 4152.24],
        index_member_all: ['000001.SZ', '801780.SI', '银行', '801192.SI', '银行Ⅱ', '851911.SI', '股份制银行', 'Y'],
        top10_cb_holders: ['110000.SH', '20200102', 1, '某基金', 100000, 5.2],
        pledge_stat: ['000001.SZ', '20200102', 3, 1000, 200, 19405918198, 0.5],
      };
      const idFields = new Set(['ts_code', 'trade_date', 'cal_date', 'end_date', 'ann_date', 'ipo_date', 'publish_date', 'change_date', 'is_new']);
      const allApis = Object.keys(TUSHARE_TEST_PROBES);
      assert.strictEqual(allApis.length, 25, `应覆盖全部 25 个探测接口，实际=${allApis.length}`);

      const origRequest = https.request;
      const origTsToken = process.env.TUSHARE_TOKEN;
      process.env.TUSHARE_TOKEN = TS_TOKEN;
      const extApiCfg = require('../services/externalApiConfig');
      const origGetRuntime = extApiCfg.getProviderRuntime;
      extApiCfg.getProviderRuntime = async () => ({ provider: 'tushare', primary: TS_TOKEN, backup: '', mode: 'primary' });
      const stubHttps = (payload) => {
        https.request = (url, opts, cb) => {
          const req = new EventEmitter();
          req.write = () => {}; req.destroy = () => {};
          req.end = () => {
            const res = new EventEmitter();
            res.statusCode = 200; res.setEncoding = () => {};
            cb(res);
            process.nextTick(() => { res.emit('data', JSON.stringify(payload)); res.emit('end'); });
          };
          return req;
        };
      };

      try {
        let matrixCount = 0;
        for (const api of allApis) {
          const spec = TUSHARE_TEST_PROBES[api];
          const fields = spec.fields.split(',').map(f => f.trim());
          const okRow = validSamples[api];
          const strippedRow = okRow.map((v, i) => (idFields.has(fields[i]) ? v : null));
          assert.ok(okRow && okRow.length === fields.length, `缺少有效样本: ${api}`);

          // 1 & 2: 主动探测入口（正/负）
          await seedOpenCircuit('tushare', api, TS_FP);
          stubHttps({ code: 0, msg: '', data: { fields, items: [okRow] } });
          const prOk = await probeExpiredCircuits({
            force: true,
            deps: {
              loadExpiredOpenCircuits: async () => [{ source: 'tushare', api_name: api, token_fingerprint: TS_FP, state: 'open' }],
              getProviderRuntime: async () => ({ primary: TS_TOKEN, backup: '' }),
              readTushareHealth,
            },
          });
          assert.strictEqual(prOk.recovered, 1, `主动探测正样本 ${api} 必须恢复`);
          assert.strictEqual((await readCircuitState('tushare', api, TS_FP)).state, 'closed');
          matrixCount += 1;

          await seedOpenCircuit('tushare', api, TS_FP);
          stubHttps({ code: 0, msg: '', data: { fields, items: [strippedRow] } });
          const prBad = await probeExpiredCircuits({
            force: true,
            deps: {
              loadExpiredOpenCircuits: async () => [{ source: 'tushare', api_name: api, token_fingerprint: TS_FP, state: 'open' }],
              getProviderRuntime: async () => ({ primary: TS_TOKEN, backup: '' }),
              readTushareHealth,
            },
          });
          assert.strictEqual(prBad.recovered, 0, `主动探测负样本 ${api} 不得恢复`);
          assert.strictEqual((await readCircuitState('tushare', api, TS_FP)).state, 'open');
          matrixCount += 1;

          // 3 & 4: 正常业务入口 tushareQuery（正/负）
          delete require.cache[require.resolve('../services/tushare')];
          const tushare = require('../services/tushare');
          await seedOpenCircuit('tushare', api, TS_FP);
          stubHttps({ code: 0, msg: '', data: { fields, items: [okRow] } });
          await tushare.tushareQuery(api, spec.params, spec.fields);
          const bizOkRow = await readCircuitState('tushare', api, TS_FP);
          assert.strictEqual(bizOkRow.state, 'closed', `正常业务正样本 ${api} 必须关闭熔断`);
          assert.ok(bizOkRow.last_success_at, `正常业务正样本 ${api} 必须写入 last_success_at`);
          matrixCount += 1;

          await seedOpenCircuit('tushare', api, TS_FP);
          stubHttps({ code: 0, msg: '', data: { fields, items: [strippedRow] } });
          await assert.rejects(() => tushare.tushareQuery(api, spec.params, spec.fields), err => err && err.code === 'INVALID_RESPONSE');
          const bizBadRow = await readCircuitState('tushare', api, TS_FP);
          assert.strictEqual(bizBadRow.state, 'open', `正常业务负样本 ${api} 不得关闭熔断`);
          assert.strictEqual(bizBadRow.last_success_at, null, `正常业务负样本 ${api} 不得写入成功时间`);
          matrixCount += 1;
        }
        assert.strictEqual(matrixCount, 100, `必须完整跑通 100 组双入口正负矩阵，实际=${matrixCount}`);

        // allowEmpty: true 返回空数组时，业务正常收到空数组但熔断必须保持 open！
        await seedOpenCircuit('tushare', 'daily', TS_FP);
        stubHttps({ code: 0, msg: '', data: { fields: ['ts_code', 'trade_date', 'close'], items: [] } });
        delete require.cache[require.resolve('../services/tushare')];
        const tushare = require('../services/tushare');
        const emptyData = await tushare.tushareQuery('daily', { ts_code: '000001.SZ' }, 'ts_code,trade_date,close', { allowEmpty: true });
        assert.strictEqual(emptyData.items.length, 0);
        const stillOpen = await readCircuitState('tushare', 'daily', TS_FP);
        assert.strictEqual(stillOpen.state, 'open', 'allowEmpty 空数组不得关闭熔断');
        assert.strictEqual(stillOpen.last_success_at, null);
        assert.strictEqual(stillOpen.probe_in_flight, false);

        // 专项毒样本：2019 年报返回 2025 三季报、价格返回数组 [1]、日期 '20200102wrong'
        assert.throws(() => validateTushareProbeResult('income', {
          data_count: 1,
          returned_data: { fields: ['ts_code', 'ann_date', 'end_date', 'total_revenue', 'n_income_attr_p'], items: [['000001.SZ', '20251030', '20250930', 1000, 100]] },
        }), '请求 2019 年报返回 2025 三季报必须拒绝');
        const arrNorm = normalizeReturnedData({ fields: ['ts_code', 'trade_date', 'close'], items: [['000001.SZ', '20200102', [1]]] });
        assert.throws(() => validateTushareProbeResult('daily', { data_count: 1, returned_data: arrNorm }), '价格返回数组 [1] 必须拒绝');
        assert.throws(() => validateTushareProbeResult('daily', {
          data_count: 1,
          returned_data: { fields: ['ts_code', 'trade_date', 'close'], items: [['000001.SZ', '20200102wrong', 16.87]] },
        }), '脏日期 20200102wrong 必须拒绝');

        // 正常业务行情请求返回全无效价格时不得关闭熔断
        await seedOpenCircuit('tushare', 'daily', TS_FP);
        stubHttps({ code: 0, msg: '', data: { fields: ['ts_code', 'trade_date', 'close'], items: [['000001.SZ', '20200102', -1], ['000001.SZ', '20200103', true]] } });
        await assert.rejects(() => tushare.tushareQuery('daily', { ts_code: '000001.SZ' }, 'ts_code,trade_date,close'), err => err && err.code === 'INVALID_RESPONSE');
        assert.strictEqual((await readCircuitState('tushare', 'daily', TS_FP)).state, 'open', '全无效价格业务响应不得关闭熔断');
      } finally {
        https.request = origRequest;
        extApiCfg.getProviderRuntime = origGetRuntime;
        if (origTsToken === undefined) delete process.env.TUSHARE_TOKEN;
        else process.env.TUSHARE_TOKEN = origTsToken;
      }
    });

    await test('F-08 DB：HTTP 429 响应含 permission 文案或 code=2002 仍必须归类 RATE_LIMIT 并递增计数', async () => {
      const origRequest = https.request;
      const origTsToken = process.env.TUSHARE_TOKEN;
      process.env.TUSHARE_TOKEN = TS_TOKEN;
      const extApiCfg = require('../services/externalApiConfig');
      const origGetRuntime = extApiCfg.getProviderRuntime;
      extApiCfg.getProviderRuntime = async () => ({ provider: 'tushare', primary: TS_TOKEN, backup: '', mode: 'primary' });
      const conflictBodies = [
        { name: 'HTML permission 429', body: '<html>Permission denied: too many requests</html>' },
        { name: 'JSON code 2002 429', body: JSON.stringify({ code: 2002, msg: 'permission denied' }) },
      ];
      try {
        for (const c of conflictBodies) {
          https.request = (url, opts, cb) => {
            const req = new EventEmitter();
            req.write = () => {}; req.destroy = () => {};
            req.end = () => {
              const res = new EventEmitter();
              res.statusCode = 429; res.setEncoding = () => {};
              cb(res);
              process.nextTick(() => { res.emit('data', c.body); res.emit('end'); });
            };
            return req;
          };
          await seedOpenCircuit('tushare', 'daily', TS_FP);
          const pr = await probeExpiredCircuits({
            force: true,
            deps: {
              loadExpiredOpenCircuits: async () => [{ source: 'tushare', api_name: 'daily', token_fingerprint: TS_FP, state: 'open' }],
              getProviderRuntime: async () => ({ primary: TS_TOKEN, backup: '' }),
              readTushareHealth,
            },
          });
          assert.strictEqual(pr.results[0].code, 'RATE_LIMIT', `探测入口 ${c.name} 必须归类 RATE_LIMIT`);
          assert.strictEqual(Number((await readCircuitState('tushare', 'daily', TS_FP)).consecutive_rate_limit_count), 2);

          await seedOpenCircuit('tushare', 'daily', TS_FP);
          delete require.cache[require.resolve('../services/tushare')];
          const tushare = require('../services/tushare');
          await assert.rejects(() => tushare.tushareQuery('daily', { ts_code: '000001.SZ' }, 'ts_code,trade_date,close'), err => err && err.code === 'RATE_LIMIT');
          assert.strictEqual(Number((await readCircuitState('tushare', 'daily', TS_FP)).consecutive_rate_limit_count), 2);
        }
      } finally {
        https.request = origRequest;
        extApiCfg.getProviderRuntime = origGetRuntime;
        if (origTsToken === undefined) delete process.env.TUSHARE_TOKEN;
        else process.env.TUSHARE_TOKEN = origTsToken;
      }
    });

    await test('F-02 DB：理杏仁 4 接口双入口（主动探测+业务请求）、精确交易所校验与 A 股估值逐证券核查', async () => {
      const origLxToken = process.env.LIXINGER_TOKEN;
      process.env.LIXINGER_TOKEN = LX_TOKEN;
      const lixingerOfficial = require('../services/lixingerOfficial');
      const lixingerAdapter = require('../dataAccess/adapters/lixingerDatasetAdapter');
      try {
        // 1) 4 个已登记恢复接口：正常业务入口收到空数据或错股均不得关闭熔断
        const bizEndpoints = [
          { src: 'lixinger_official:cn.company.profile', key: 'cn/company/profile', params: { stockCodes: ['600519'] }, badData: [[], [{}], [{ stockCode: '000001', companyName: '平安银行' }], [{ stockCode: '600519.SZ', companyName: '错交易所' }], [{ stockCode: '600519.BJ', companyName: '错交易所' }], [{ stockCode: ['600519'], companyName: '数组代码' }]] },
          { src: 'lixinger_official:cn.company', key: 'cn/company', params: { stockCodes: ['600519'] }, badData: [[], [{}], [{ stockCode: '000001', name: '平安银行' }]] },
          { src: 'lixinger_official:hk.company', key: 'hk/company', params: { stockCodes: ['00700'] }, badData: [[], [{}], [{ stockCode: '00941', name: '中国移动' }], [{ stockCode: '00700.SH', name: '错市场' }]] },
          { src: 'lixinger_official:cn.company.fundamental.non_financial', key: 'cn/company/fundamental/non_financial', params: { date: '2026-12-30', stockCodes: ['600519'], metricsList: ['pe_ttm'] }, badData: [[], [{}], [{ stockCode: '000001', date: '2026-12-30', pe_ttm: 5.5 }], [{ stockCode: '600519.SZ', date: '2026-12-30', pe_ttm: 25 }], [{ stockCode: ['600519'], date: '2026-12-30', pe_ttm: 25 }]] },
        ];
        for (const ep of bizEndpoints) {
          for (const badRows of ep.badData) {
            await seedOpenCircuit(ep.src, '*', LX_FP);
            await lixingerOfficial.callEndpoint(ep.key, ep.params, {
              dataset: `biz_test:${ep.key}`,
              persist: false,
              fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ code: 1, message: 'success', data: badRows }) }),
            });
            const after = await readCircuitState(ep.src, '*', LX_FP);
            assert.strictEqual(after.state, 'open', `正常业务入口 ${ep.key} 无效样本 ${JSON.stringify(badRows)} 不得关闭熔断`);
            assert.strictEqual(after.last_success_at, null);
            assert.strictEqual(after.probe_in_flight, false);
          }
        }

        // 2) 主动探测拒绝 600519.SZ / 600519.BJ / ['600519']
        const pfSrc = 'lixinger_official:cn.company.profile';
        for (const badCode of ['600519.SZ', '600519.BJ', ['600519']]) {
          await seedOpenCircuit(pfSrc, '*', LX_FP);
          const r = await probeExpiredCircuits({
            force: true,
            deps: {
              lixingerToken: LX_TOKEN,
              loadExpiredOpenCircuits: async () => [{ source: pfSrc, api_name: '*', token_fingerprint: LX_FP, state: 'open' }],
              callLixingerEndpoint: (key, params, opts) => lixingerOfficial.callEndpoint(key, params, {
                ...opts,
                fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ code: 1, message: 'success', data: [{ stockCode: badCode, companyName: '贵州茅台' }] }) }),
              }),
            },
          });
          assert.strictEqual(r.recovered, 0, `主动探测错误交易所/类型 ${JSON.stringify(badCode)} 不得恢复`);
          assert.strictEqual((await readCircuitState(pfSrc, '*', LX_FP)).state, 'open');
        }

        // 3) 实际估值适配器 A 股逐证券核查
        const origFetch = global.fetch;
        const callOrig = lixingerOfficial.callEndpoint;
        const adapterPath = require.resolve('../dataAccess/adapters/lixingerDatasetAdapter');
        const officialPath = require.resolve('../services/lixingerOfficial');
        const origOfficialMod = require.cache[officialPath];
        const testCases = [
          { name: '空数组', data: [], expectComplete: false },
          { name: '空对象', data: [{}], expectComplete: false },
          { name: '其他股票', data: [{ stockCode: '000001', date: '2026-12-30', pb: 0.9, mc: 3e11, pe_ttm: 5.5 }], expectComplete: false },
          { name: '2018 历史日期', data: [{ stockCode: '600519', date: '2018-01-02', pb: 8.1, mc: 9e11, pe_ttm: 35 }], expectComplete: false },
          { name: '正确股票日期字段', data: [{ stockCode: '600519', date: '2026-12-30', pb: 7.5, mc: 1.9e12, pe_ttm: 22.1 }], expectComplete: true },
        ];
        try {
          for (const tc of testCases) {
            require.cache[officialPath] = {
              id: officialPath, filename: officialPath, loaded: true,
              exports: { ...lixingerOfficial, callEndpoint: async () => ({ rows: tc.data, total: tc.data.length, empty: tc.data.length === 0 }) },
            };
            delete require.cache[adapterPath];
            const freshAdapter = require('../dataAccess/adapters/lixingerDatasetAdapter');
            const detail = await freshAdapter.resolveValuationRowsDetailed({ codes: ['600519.SH'], tradeDate: '2026-12-30' });
            assert.strictEqual(detail.businessComplete, tc.expectComplete, `A 股估值适配器 ${tc.name} businessComplete 应为 ${tc.expectComplete}，实际=${detail.businessComplete} gaps=${JSON.stringify(detail.gaps)}`);
          }
        } finally {
          global.fetch = origFetch;
          if (origOfficialMod) require.cache[officialPath] = origOfficialMod;
          delete require.cache[adapterPath];
        }
        assert.ok(lixingerAdapter && typeof callOrig === 'function');
      } finally {
        if (origLxToken === undefined) delete process.env.LIXINGER_TOKEN;
        else process.env.LIXINGER_TOKEN = origLxToken;
      }
    });

    await test('F-01 批量多证券真实数据层回归：daily / cb_daily / rt_min(含 time) 两只正常返回且错股仍拒', async () => {
      const origRequest = https.request;
      const origTsToken = process.env.TUSHARE_TOKEN;
      process.env.TUSHARE_TOKEN = TS_TOKEN;
      const extApiCfg = require('../services/externalApiConfig');
      const origGetRuntime = extApiCfg.getProviderRuntime;
      extApiCfg.getProviderRuntime = async () => ({ provider: 'tushare', primary: TS_TOKEN, backup: '', mode: 'primary' });
      const stubHttps = (payload) => {
        https.request = (url, opts, cb) => {
          const req = new EventEmitter();
          req.write = () => {}; req.destroy = () => {};
          req.end = () => {
            const res = new EventEmitter();
            res.statusCode = 200; res.setEncoding = () => {};
            cb(res);
            process.nextTick(() => { res.emit('data', JSON.stringify(payload)); res.emit('end'); });
          };
          return req;
        };
      };
      try {
        // 清理前序可能残留的熔断记录，再单独测试批量请求
        await pool.query(`DELETE FROM ops.external_circuits WHERE token_fingerprint=$1`, [TS_FP]);
        delete require.cache[require.resolve('../services/tushare')];
        delete require.cache[require.resolve('../dataAccess/marketDatasets')];
        const md = require('../dataAccess/marketDatasets');

        // 1) 批量 daily 两只
        stubHttps({
          code: 0, msg: '',
          data: {
            fields: ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'vol', 'amount'],
            items: [
              ['600519.SH', '20261230', 1500, 1520, 1490, 1510, 1000, 1510000],
              ['000001.SZ', '20261230', 11.2, 11.5, 11.1, 11.4, 2000, 22800],
            ],
          },
        });
        const lixingerOfficial = require('../services/lixingerOfficial');
        const origBatch = require('../dataAccess/adapters/lixingerDatasetAdapter').resolveStockDailyBatch;
        const adapterMod = require('../dataAccess/adapters/lixingerDatasetAdapter');
        adapterMod.resolveStockDailyBatch = async () => ({ rows: [], missing: ['600519.SH', '000001.SZ'] });
        try {
          const stockRows = await md.readStockDailyBatch({ tsCodes: ['600519.SH', '000001.SZ'], tradeDate: '2026-12-30' });
          assert.strictEqual(stockRows.length, 2, '批量 daily 两只应正常返回 2 行');
          assert.deepStrictEqual(stockRows.map(r => r.ts_code).sort(), ['000001.SZ', '600519.SH']);
        } finally {
          adapterMod.resolveStockDailyBatch = origBatch;
        }

        // 2) 批量 cb_daily 两只
        stubHttps({
          code: 0, msg: '',
          data: {
            fields: ['ts_code', 'trade_date', 'close'],
            items: [['113001.SH', '20261230', 112.5], ['127001.SZ', '20261230', 118.2]],
          },
        });
        const cbRows = await md.readConvertibleBondQuotes({ tradeDate: '2026-12-30', codes: ['113001.SH', '127001.SZ'], fields: 'ts_code,trade_date,close' });
        assert.strictEqual(cbRows.length, 2, '批量 cb_daily 两只应正常返回 2 行');

        // 3) 批量 rt_min 两只（含 time 字段）
        stubHttps({
          code: 0, msg: '',
          data: {
            fields: ['ts_code', 'time', 'close'],
            items: [['600519.SH', '2026-12-30 14:55:00', 1510], ['000001.SZ', '2026-12-30 14:55:00', 11.4]],
          },
        });
        const minMap = await md.readMinuteQuotes({ codes: ['600519.SH', '000001.SZ'], fields: 'ts_code,time,close' });
        assert.strictEqual(minMap.size, 2, '批量 rt_min(含 time) 两只应正常返回 2 条');

        // 4) 批量请求全部返回错股时仍须拒绝且不关闭熔断
        await seedOpenCircuit('tushare', 'cb_daily', TS_FP);
        stubHttps({
          code: 0, msg: '',
          data: { fields: ['ts_code', 'trade_date', 'close'], items: [['999999.SH', '20261230', 100]] },
        });
        await assert.rejects(
          () => md.readConvertibleBondQuotes({ tradeDate: '2026-12-30', codes: ['113001.SH', '127001.SZ'], fields: 'ts_code,trade_date,close' }),
          err => err && err.code === 'INVALID_RESPONSE'
        );
        assert.strictEqual((await readCircuitState('tushare', 'cb_daily', TS_FP)).state, 'open', '批量全错股不得关闭熔断');
        assert.ok(lixingerOfficial);
      } finally {
        https.request = origRequest;
        extApiCfg.getProviderRuntime = origGetRuntime;
        if (origTsToken === undefined) delete process.env.TUSHARE_TOKEN;
        else process.env.TUSHARE_TOKEN = origTsToken;
      }
    });

    await test('F-02 DB 端到端：readStockValuationRows 过滤错误估值并启用备源，仅有效证据关闭真实缺口', async () => {
      const targetDate = '2026-12-30';
      const origRequest = https.request;
      const origTsToken = process.env.TUSHARE_TOKEN;
      process.env.TUSHARE_TOKEN = TS_TOKEN;
      const extApiCfg = require('../services/externalApiConfig');
      const origGetRuntime = extApiCfg.getProviderRuntime;
      extApiCfg.getProviderRuntime = async () => ({ provider: 'tushare', primary: TS_TOKEN, backup: '', mode: 'primary' });

      // 准备 Tushare daily_basic 正确备源响应
      https.request = (url, opts, cb) => {
        const req = new EventEmitter();
        req.write = () => {}; req.destroy = () => {};
        req.end = () => {
          const res = new EventEmitter();
          res.statusCode = 200; res.setEncoding = () => {};
          cb(res);
          process.nextTick(() => {
            res.emit('data', JSON.stringify({
              code: 0, msg: '',
              data: {
                fields: ['ts_code', 'trade_date', 'pe', 'pe_ttm', 'pb', 'dv_ttm', 'total_mv', 'circ_mv'],
                items: [['600519.SH', '20261230', 22.0, 22.5, 7.6, 3.1, 190000000, 190000000]],
              },
            }));
            res.emit('end');
          });
        };
        return req;
      };

      const officialPath = require.resolve('../services/lixingerOfficial');
      const adapterPath = require.resolve('../dataAccess/adapters/lixingerDatasetAdapter');
      const mdPath = require.resolve('../dataAccess/marketDatasets');
      const origOfficial = require.cache[officialPath];
      const vq = require('../dataAccess/valuationQualityIssues');
      const seedDetail = {
        planned: 1, succeeded: 0, failed: 1, notAttempted: 0, emptyBatches: 0,
        scope: { kind: 'snapshot', tradeDate: targetDate, codes: 1 },
        failures: [{
          tradeDate: targetDate,
          tsCodes: ['600519.SH'],
          stockCodes: ['600519'],
          reason: 'test_seed_gap',
        }],
      };
      const fieldCode = vq.unitsFromDetail('snapshot', seedDetail)[0].fieldCode;
      const seedOpenGap = async () => {
        await pool.query(`DELETE FROM ops.data_quality_issues WHERE dataset_code=$1 AND field_code=$2`, [vq.DATASET_CODE, fieldCode]);
        const res = await vq.recordGaps({ kind: 'snapshot', stage: 'snapshot', detail: seedDetail }, pool);
        assert.strictEqual(res.recorded, 1, '测试夹具必须通过真实 recordGaps 写入 1 条 partial_fetch 缺口');
      };
      const gapStatus = async () => {
        const r = await pool.query(
          `SELECT status FROM ops.data_quality_issues WHERE dataset_code=$1 AND field_code=$2 AND issue_type=$3 ORDER BY issue_id DESC LIMIT 1`,
          [vq.DATASET_CODE, fieldCode, vq.ISSUE_TYPE]
        );
        return r.rows[0] ? r.rows[0].status : null;
      };

      const scenarios = [
        { name: '2018 年旧估值', rows: [{ stockCode: '600519', date: '2018-01-02', pb: 8.1, mc: 9e11, pe_ttm: 35 }], expectSource: 'tushare', expectGap: 'open' },
        { name: '缺少日期', rows: [{ stockCode: '600519', pb: 7.5, mc: 1.9e12, pe_ttm: 22.1 }], expectSource: 'tushare', expectGap: 'open' },
        { name: 'pb=true mc=[500] 异常类型', rows: [{ stockCode: '600519', date: '2026-12-30', pb: true, mc: [500], pe_ttm: 22.1 }], expectSource: 'tushare', expectGap: 'open' },
        { name: '2026-12-30wrong 脏日期', rows: [{ stockCode: '600519', date: '2026-12-30wrong', pb: 7.5, mc: 1.9e12, pe_ttm: 22.1 }], expectSource: 'tushare', expectGap: 'open' },
        { name: '同日正确与错误日期混合', rows: [{ stockCode: '600519', date: '2026-12-30', pb: 7.5, mc: 1.9e12, pe_ttm: 22.1 }, { stockCode: '600519', date: '2018-01-02', pb: 8.1, mc: 9e11, pe_ttm: 35 }], expectSource: 'tushare', expectGap: 'open' },
        { name: '唯一正确估值', rows: [{ stockCode: '600519', date: '2026-12-30', pb: 7.5, mc: 1.9e12, pe_ttm: 22.1 }], expectSource: 'lixinger_official', expectGap: 'resolved' },
      ];
      try {
        for (const sc of scenarios) {
          await seedOpenGap();
          await pool.query(`DELETE FROM ops.external_circuits WHERE token_fingerprint=$1`, [TS_FP]);
          const origModExports = origOfficial ? origOfficial.exports : require('../services/lixingerOfficial');
          require.cache[officialPath] = {
            id: officialPath, filename: officialPath, loaded: true,
            exports: { ...origModExports, callEndpoint: async () => ({ rows: sc.rows, total: sc.rows.length, empty: sc.rows.length === 0 }) },
          };
          delete require.cache[adapterPath];
          delete require.cache[mdPath];
          delete require.cache[require.resolve('../services/tushare')];
          const md = require('../dataAccess/marketDatasets');
          const out = await md.readStockValuationRows({ tradeDate: targetDate });
          assert.strictEqual(out.length, 1, `${sc.name} 必须唯一输出 1 条，实际=${out.length}`);
          assert.strictEqual(out[0].source_code, sc.expectSource, `${sc.name} 来源应为 ${sc.expectSource}，实际=${out[0].source_code}`);
          assert.strictEqual(await gapStatus(), sc.expectGap, `${sc.name} 缺口状态应为 ${sc.expectGap}，实际=${await gapStatus()}`);
        }
        assert.ok(vq);
      } finally {
        https.request = origRequest;
        extApiCfg.getProviderRuntime = origGetRuntime;
        if (origOfficial) require.cache[officialPath] = origOfficial;
        delete require.cache[adapterPath];
        delete require.cache[mdPath];
        if (origTsToken === undefined) delete process.env.TUSHARE_TOKEN;
        else process.env.TUSHARE_TOKEN = origTsToken;
        await pool.query(`DELETE FROM ops.data_quality_issues WHERE dataset_code=$1 AND field_code=$2`, [vq.DATASET_CODE, fieldCode]).catch(() => {});
      }
    });

    await test('F-05 DB：已有 2018-01-02 旧缓存后混合批次刷新并重启重新加载，旧价不得死灰复燃（含上游空数组）', async () => {
      const { tsDateStr } = require('../services/tushareFormat');
      const todayYmd = tsDateStr(new Date());
      const testCodes = ['600519.SH', '600520.SH', '600521.SH', '600522.SH', '600523.SH'];
      const md = require('../dataAccess/marketDatasets');
      const origDaily = md.readStockDailyByDate;
      const origRt = md.readRealtimeQuotes;
      md.readRealtimeQuotes = async () => new Map();
      try {
        // 预先向 DB 写入 5 条 2018-01-02 的旧价格 55（fetched_at=now() 模拟最毒场景）
        await pool.query(`DELETE FROM market_quote_cache WHERE source='tushare_daily' AND symbol = ANY($1::text[])`, [testCodes]);
        for (const c of testCodes) {
          await pool.query(
            `INSERT INTO market_quote_cache (symbol, source, code, market, name, price, change_pct, quote_time, fetched_at)
             VALUES ($1, 'tushare_daily', $1, 'sh', '', 55, 0, '2018-01-02T15:00:00+08:00'::timestamptz, now())`,
            [c]
          );
        }

        // 1) 上游返回空数组时，严禁把 2018-01-02 旧缓存当成有效价格返回
        md.readStockDailyByDate = async () => [];
        delete require.cache[require.resolve('../services/market')];
        const mEmpty = require('../services/market');
        const emptyBatch = await mEmpty.fetchQuotesByCodes(testCodes, { caller: 'test:f05-empty-old' });
        for (const c of testCodes) {
          assert.strictEqual(emptyBatch[c].price, null, `上游空数组时旧缓存 ${c} 不得返回 55`);
        }

        // 2) 混合批次刷新：3 条 2018-01-02 错日 + 2 条当日正日
        md.readStockDailyByDate = async () => [
          { ts_code: '600519.SH', trade_date: '20180102', close: 10, pct_chg: 1 },
          { ts_code: '600520.SH', trade_date: todayYmd, close: 11, pct_chg: 2 },
          { ts_code: '600521.SH', trade_date: '20180102', close: 12, pct_chg: 1 },
          { ts_code: '600522.SH', trade_date: todayYmd, close: 13, pct_chg: 3 },
          { ts_code: '600523.SH', trade_date: '20180102', close: 14, pct_chg: 1 },
        ];
        delete require.cache[require.resolve('../services/market')];
        const mMix = require('../services/market');
        const firstRun = await mMix.fetchQuotesByCodes(testCodes, { caller: 'test:f05-reload-1' });
        assert.strictEqual(firstRun['600519.SH'].price, null);
        assert.strictEqual(firstRun['600520.SH'].price, 11);
        assert.strictEqual(firstRun['600521.SH'].price, null);
        assert.strictEqual(firstRun['600522.SH'].price, 13);
        assert.strictEqual(firstRun['600523.SH'].price, null);

        // 3) 模拟进程重新加载（清空 require.cache），并将上游切为空数组且统计调用次数 → 3 条旧 55 不得出现，2 条当日有效缓存独立命中且零外采！
        let reloadUpstreamCalls = 0;
        md.readStockDailyByDate = async () => { reloadUpstreamCalls += 1; return []; };
        delete require.cache[require.resolve('../services/market')];
        const mReload = require('../services/market');
        const secondRun = await mReload.fetchQuotesByCodes(testCodes, { caller: 'test:f05-reload-2' });
        assert.strictEqual(secondRun['600519.SH'].price, null, '重新加载后 600519 旧价 55 不得死灰复燃');
        assert.strictEqual(secondRun['600520.SH'].price, 11, '重新加载后 600520 有效当日缓存（PG Date）必须命中 11');
        assert.strictEqual(secondRun['600521.SH'].price, null, '重新加载后 600521 旧价 55 不得死灰复燃');
        assert.strictEqual(secondRun['600522.SH'].price, 13, '重新加载后 600522 有效当日缓存（PG Date）必须命中 13');
        assert.strictEqual(secondRun['600523.SH'].price, null, '重新加载后 600523 旧价 55 不得死灰复燃');
        assert.strictEqual(reloadUpstreamCalls, 0, '命中有效当日缓存后不得重复外采上游');

        // 4) UTC 跨日边界：2026-12-30T16:30:00Z = 北京时间 2026-12-31 00:30:00
        const { strictYmd } = require('../services/tushareFormat');
        assert.strictEqual(strictYmd(new Date('2026-12-30T16:30:00Z'), { allowIsoTimestamp: true }), '20261231');
        assert.strictEqual(strictYmd('2026-12-30T16:30:00Z', { allowIsoTimestamp: true }), '20261231');
      } finally {
        md.readStockDailyByDate = origDaily;
        md.readRealtimeQuotes = origRt;
        await pool.query(`DELETE FROM market_quote_cache WHERE source='tushare_daily' AND symbol = ANY($1::text[])`, [testCodes]).catch(() => {});
      }
    });

    await test('F-01/F-02 DB 写入回归：混合异常批次过滤、同日冲突顺序无关且零 PG 21000、备源异常类型不落库', async () => {
      const targetDate = '2026-12-30';
      const targetYmd = '20261230';
      const origRequest = https.request;
      const origTsToken = process.env.TUSHARE_TOKEN;
      process.env.TUSHARE_TOKEN = TS_TOKEN;
      const extApiCfg = require('../services/externalApiConfig');
      const origGetRuntime = extApiCfg.getProviderRuntime;
      extApiCfg.getProviderRuntime = async () => ({ provider: 'tushare', primary: TS_TOKEN, backup: '', mode: 'primary' });
      const stubHttps = (payload) => {
        https.request = (url, opts, cb) => {
          const req = new EventEmitter();
          req.write = () => {}; req.destroy = () => {};
          req.end = () => {
            const res = new EventEmitter();
            res.statusCode = 200; res.setEncoding = () => {};
            cb(res);
            process.nextTick(() => {
              res.emit('data', JSON.stringify(payload));
              res.emit('end');
            });
          };
          return req;
        };
      };
      const md = require('../dataAccess/marketDatasets');
      const adapterMod = require('../dataAccess/adapters/lixingerDatasetAdapter');
      const origBatch = adapterMod.resolveStockDailyBatch;
      adapterMod.resolveStockDailyBatch = async ({ tsCodes }) => ({ rows: [], missing: tsCodes });

      const officialPath = require.resolve('../services/lixingerOfficial');
      const origOfficial = require.cache[officialPath];
      const vq = require('../dataAccess/valuationQualityIssues');
      const store = require('../services/convertibleBondAnalysisStore');
      const seedDetail = {
        planned: 1, succeeded: 0, failed: 1, notAttempted: 0, emptyBatches: 0,
        scope: { kind: 'snapshot', tradeDate: targetDate, codes: 1 },
        failures: [{ tradeDate: targetDate, tsCodes: ['600519.SH'], stockCodes: ['600519'], reason: 'r7_conflict_seed' }],
      };
      const fieldCode = vq.unitsFromDetail('snapshot', seedDetail)[0].fieldCode;
      const client = await pool.connect();
      try {
        // 1) F-01 混合异常批次：daily / cb_daily / rt_min
        stubHttps({
          code: 0, msg: '',
          data: {
            fields: ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'vol', 'amount'],
            items: [
              ['600519.SH', targetYmd, 1500, 1520, 1490, 1510, 100, 150000],
              ['999999.SH', targetYmd, 10, 11, 9, 10.5, 100, 1000], // 未请求证券
              ['000001.SZ', '20180102', 10, 11, 9, 10.5, 100, 1000], // 错日
              ['000002.SZ', targetYmd, 20, 21, 19, 20.0, 100, 2000], // 冲突 1
              ['000002.SZ', targetYmd, 20, 21, 19, 25.0, 100, 2500], // 冲突 2
            ],
          },
        });
        const mixedDaily = await md.readStockDailyBatch({ tsCodes: ['600519.SH', '000001.SZ', '000002.SZ'], tradeDate: targetDate });
        assert.deepStrictEqual(mixedDaily.map(r => r.ts_code), ['600519.SH'], 'daily 混合异常批次必须只保留合格唯一行');

        stubHttps({
          code: 0, msg: '',
          data: {
            fields: ['ts_code', 'trade_date', 'close'],
            items: [
              ['113001.SH', targetYmd, 112.5],
              ['119999.SH', targetYmd, 100.0], // 未请求
              ['127001.SZ', '20180102', 118.2], // 错日
              ['128001.SZ', targetYmd, 110.0], // 冲突 1
              ['128001.SZ', targetYmd, 115.0], // 冲突 2
            ],
          },
        });
        const mixedCb = await md.readConvertibleBondQuotes({ tradeDate: targetDate, codes: ['113001.SH', '127001.SZ', '128001.SZ'], fields: 'ts_code,trade_date,close' });
        assert.deepStrictEqual(mixedCb.map(r => r.ts_code), ['113001.SH'], 'cb_daily 混合异常批次必须只保留合格唯一行');

        stubHttps({
          code: 0, msg: '',
          data: {
            fields: ['ts_code', 'time', 'close'],
            items: [
              ['600519.SH', `${targetDate} 14:55:00`, 1510],
              ['999999.SH', `${targetDate} 14:55:00`, 10], // 未请求
              ['000001.SZ', 'bad-time-value', 11.4], // 非法时间
              ['000002.SZ', `${targetDate} 14:55:00`, 20.0], // 冲突 1
              ['000002.SZ', `${targetDate} 14:55:00`, 21.0], // 冲突 2
            ],
          },
        });
        const mixedMin = await md.readMinuteQuotes({ codes: ['600519.SH', '000001.SZ', '000002.SZ'], fields: 'ts_code,time,close', tradeDate: targetDate });
        assert.deepStrictEqual([...mixedMin.keys()], ['600519.SH'], 'rt_min 混合异常批次必须只保留合格唯一行');

        // 2) F-01/F-02 真实数据库写入层（事务回滚隔离）
        await client.query('BEGIN');
        const srcRes = await client.query(`SELECT source_id FROM ops.data_sources WHERE source_code='tushare' LIMIT 1`);
        const sourceId = srcRes.rows[0].source_id;
        const instA = await client.query(
          `INSERT INTO core.instruments(canonical_code, name, asset_class, market, exchange_code, currency_code, status)
           VALUES ('990011.SH', 'R7测试A', 'stock', 'CN', 'SSE', 'CNY', 'listed')
           ON CONFLICT (canonical_code) DO UPDATE SET name=EXCLUDED.name RETURNING instrument_id`
        );
        const instB = await client.query(
          `INSERT INTO core.instruments(canonical_code, name, asset_class, market, exchange_code, currency_code, status)
           VALUES ('990012.SZ', 'R7测试B', 'stock', 'CN', 'SZSE', 'CNY', 'listed')
           ON CONFLICT (canonical_code) DO UPDATE SET name=EXCLUDED.name RETURNING instrument_id`
        );
        const idA = instA.rows[0].instrument_id;
        const idB = instB.rows[0].instrument_id;
        const imap = new Map([['990011.SH', idA], ['990012.SZ', idB]]);
        // 写入层防线：expectedTradeDate 过滤错日、冲突重复不抛 21000、pb=true / total_mv=[500] 不转成 1 / 5000000
        await store.saveFullStockMarketPartition(
          client, imap,
          [
            { ts_code: '990011.SH', trade_date: targetYmd, open: 10, high: 11, low: 9, close: 10.5, vol: 100, amount: 1000 },
            { ts_code: '990012.SZ', trade_date: '20180102', open: 10, high: 11, low: 9, close: 10.5, vol: 100, amount: 1000 },
            { ts_code: '990012.SZ', trade_date: targetYmd, open: 20, high: 21, low: 19, close: 20.0, vol: 100, amount: 2000 },
            { ts_code: '990012.SZ', trade_date: targetYmd, open: 20, high: 21, low: 19, close: 25.0, vol: 100, amount: 2500 },
          ],
          [
            { ts_code: '990011.SH', trade_date: targetYmd, pe: 20, pe_ttm: 20, pb: 2, dv_ttm: 3, total_mv: 300, circ_mv: 300 },
            { ts_code: '990012.SZ', trade_date: targetYmd, pe: 20, pe_ttm: 20, pb: true, dv_ttm: 3, total_mv: [500], circ_mv: 500 },
          ],
          sourceId,
          [],
          { expectedTradeDate: targetDate }
        );
        const barsOut = await client.query(`SELECT instrument_id, trade_date::text FROM market.daily_bars WHERE instrument_id = ANY($1::bigint[]) AND source_id=$2`, [[idA, idB], sourceId]);
        assert.strictEqual(barsOut.rows.length, 1, 'daily_bars 只能写入 1 条合格当日行，不得含错日或冲突行');
        assert.strictEqual(String(barsOut.rows[0].instrument_id), String(idA));
        const valOut = await client.query(`SELECT instrument_id, pb::float AS pb, total_market_cap::float AS mv FROM market.daily_valuations WHERE instrument_id = ANY($1::bigint[]) AND source_id=$2`, [[idA, idB], sourceId]);
        assert.strictEqual(valOut.rows.length, 1, 'daily_valuations 不得写入 pb=true / total_mv=[500] 虚假估值');
        assert.strictEqual(valOut.rows[0].pb, 2);
        assert.strictEqual(valOut.rows[0].mv, 3000000);
        await client.query('ROLLBACK');

        // 3) F-02 readStockValuationRows 备源异常类型过滤 + 主源同日冲突顺序无关且保持缺口 open
        stubHttps({
          code: 0, msg: '',
          data: {
            fields: ['ts_code', 'trade_date', 'pe', 'pe_ttm', 'pb', 'dv_ttm', 'total_mv', 'circ_mv'],
            items: [
              ['600519.SH', targetYmd, 22, 22.5, 7.6, 3.1, 190000000, 190000000],
              ['000001.SZ', targetYmd, 5, 5, true, 4, [500], 500], // 备源脏类型
            ],
          },
        });
        const orders = [
          [{ stockCode: '600519', date: targetDate, pb: 5, mc: 1.9e12, pe_ttm: 22 }, { stockCode: '600519', date: targetDate, pb: 42, mc: 1.9e12, pe_ttm: 22 }],
          [{ stockCode: '600519', date: targetDate, pb: 42, mc: 1.9e12, pe_ttm: 22 }, { stockCode: '600519', date: targetDate, pb: 5, mc: 1.9e12, pe_ttm: 22 }],
        ];
        const results = [];
        for (const conflictRows of orders) {
          await pool.query(`DELETE FROM ops.data_quality_issues WHERE dataset_code=$1 AND field_code=$2`, [vq.DATASET_CODE, fieldCode]);
          await vq.recordGaps({ kind: 'snapshot', stage: 'snapshot', detail: seedDetail }, pool);
          const origModExports = origOfficial ? origOfficial.exports : require('../services/lixingerOfficial');
          require.cache[officialPath] = {
            id: officialPath, filename: officialPath, loaded: true,
            exports: { ...origModExports, callEndpoint: async () => ({ rows: conflictRows, total: conflictRows.length, empty: false }) },
          };
          delete require.cache[require.resolve('../dataAccess/adapters/lixingerDatasetAdapter')];
          delete require.cache[require.resolve('../dataAccess/marketDatasets')];
          const mdFresh = require('../dataAccess/marketDatasets');
          const out = await mdFresh.readStockValuationRows({ tradeDate: targetDate });
          const gapRow = await pool.query(`SELECT status FROM ops.data_quality_issues WHERE dataset_code=$1 AND field_code=$2 AND issue_type=$3 ORDER BY issue_id DESC LIMIT 1`, [vq.DATASET_CODE, fieldCode, vq.ISSUE_TYPE]);
          assert.strictEqual(out.length, 1, '备源脏类型 000001.SZ 必须被剔除，仅保留 600519.SH 回退行');
          assert.strictEqual(out[0].source_code, 'tushare', '主源同日冲突必须回退备源，不得依赖返回顺序采用主源');
          assert.strictEqual(out[0].pb, 7.6, '回退值必须来自合格备源而非冲突主源 5 或 42');
          assert.strictEqual(gapRow.rows[0].status, 'open', '主源同日冲突不得关闭真实缺口');
          results.push(out[0].pb);
        }
        assert.deepStrictEqual(results, [7.6, 7.6], '交换冲突记录顺序后结果必须完全一致');
      } finally {
        await client.query('ROLLBACK').catch(() => {});
        client.release();
        https.request = origRequest;
        extApiCfg.getProviderRuntime = origGetRuntime;
        adapterMod.resolveStockDailyBatch = origBatch;
        if (origOfficial) require.cache[officialPath] = origOfficial;
        delete require.cache[require.resolve('../dataAccess/adapters/lixingerDatasetAdapter')];
        delete require.cache[require.resolve('../dataAccess/marketDatasets')];
        if (origTsToken === undefined) delete process.env.TUSHARE_TOKEN;
        else process.env.TUSHARE_TOKEN = origTsToken;
        await pool.query(`DELETE FROM ops.data_quality_issues WHERE dataset_code=$1 AND field_code=$2`, [vq.DATASET_CODE, fieldCode]).catch(() => {});
      }
    });

    await test('F-01/F-02 R8 回归：合法多行转债语义（10名持有人/多次调价正反序）、历史区间补采与课堂写库全防线', async () => {
      const { validateTusharePayload, filterValidTushareRows, tsRows } = require('../services/tushareFormat');
      const { marketMultiple } = require('../domain/stockFacts');
      assert.strictEqual(marketMultiple(true), null, 'stockFacts.marketMultiple 必须拒绝 boolean true');
      assert.strictEqual(marketMultiple([500]), null, 'stockFacts.marketMultiple 必须拒绝数组 [500]');
      assert.strictEqual(marketMultiple('   '), null, 'stockFacts.marketMultiple 必须拒绝纯空格');
      assert.strictEqual(marketMultiple(2.5), 2.5);

      // 1) top10_cb_holders：10 名不同持有人正反序均保留 10 条；同名次冲突双丢
      const holderFields = ['ts_code', 'end_date', 'holder_rank', 'holder_name', 'hold_amount', 'hold_ratio'];
      const holderItems = Array.from({ length: 10 }, (_, i) => ['113001.SH', '20260930', i + 1, `持有人${i + 1}`, 1000 - i * 10, 5 - i * 0.1]);
      for (const list of [holderItems, [...holderItems].reverse()]) {
        const data = { fields: holderFields, items: list };
        assert.strictEqual(validateTusharePayload('top10_cb_holders', data, { ts_code: '113001.SH' }).ok, true);
        assert.strictEqual(filterValidTushareRows('top10_cb_holders', tsRows(data), { ts_code: '113001.SH' }).rows.length, 10);
      }
      const conflictHolders = [
        ['113001.SH', '20260930', 1, '持有人甲', 1000, 5],
        ['113001.SH', '20260930', 1, '持有人乙', 900, 4.5],
        ['113001.SH', '20260930', 2, '持有人2', 800, 4],
      ];
      assert.deepStrictEqual(
        filterValidTushareRows('top10_cb_holders', tsRows({ fields: holderFields, items: conflictHolders }), { ts_code: '113001.SH' }).rows.map(r => r.holder_rank),
        [2],
        'top10_cb_holders 同报告期同名次冲突必须双丢，仅保留无冲突名次'
      );

      // 2) cb_price_chg：同转债 2 个不同 change_date 正反序均保留 2 条
      const chgFields = ['ts_code', 'change_date', 'convert_price_initial', 'convertprice_aft'];
      const chgItems = [
        ['113001.SH', '20250601', 10.0, 9.5],
        ['113001.SH', '20260601', 10.0, 8.8],
      ];
      for (const list of [chgItems, [...chgItems].reverse()]) {
        const data = { fields: chgFields, items: list };
        assert.strictEqual(validateTusharePayload('cb_price_chg', data, { ts_code: '113001.SH' }).ok, true);
        assert.strictEqual(filterValidTushareRows('cb_price_chg', tsRows(data), { ts_code: '113001.SH' }).rows.length, 2);
      }

      // 3) 历史区间读取：readStockDailySeries / readAdjustmentFactorSeries / readStockValuationHistory
      const origRequest = https.request;
      const origTsToken = process.env.TUSHARE_TOKEN;
      process.env.TUSHARE_TOKEN = TS_TOKEN;
      const extApiCfg = require('../services/externalApiConfig');
      const origGetRuntime = extApiCfg.getProviderRuntime;
      extApiCfg.getProviderRuntime = async () => ({ provider: 'tushare', primary: TS_TOKEN, backup: '', mode: 'primary' });
      const stubHttps = (payload) => {
        https.request = (url, opts, cb) => {
          const req = new EventEmitter();
          req.write = () => {}; req.destroy = () => {};
          req.end = () => {
            const res = new EventEmitter();
            res.statusCode = 200; res.setEncoding = () => {};
            cb(res);
            process.nextTick(() => { res.emit('data', JSON.stringify(payload)); res.emit('end'); });
          };
          return req;
        };
      };
      const adapterMod = require('../dataAccess/adapters/lixingerDatasetAdapter');
      const origDaily = adapterMod.resolveStockDaily;
      const origProfile = adapterMod.resolveCnCompanyProfiles;
      const origValSeries = adapterMod.resolveValuationSeriesDetailed;
      adapterMod.resolveStockDaily = async () => [];
      adapterMod.resolveCnCompanyProfiles = async () => [];
      adapterMod.resolveValuationSeriesDetailed = async () => ({
        rows: [], planned: 1, succeeded: 1, failed: 0, notAttempted: 0, emptyBatches: 1, complete: true, failures: [], scope: { kind: 'series' },
      });
      const md = require('../dataAccess/marketDatasets');
      const startDate = '2026-12-28';
      const endDate = '2026-12-31';
      try {
        for (const conflictPair of [[13, 42], [42, 13]]) {
          stubHttps({
            code: 0, msg: '',
            data: {
              fields: ['ts_code', 'trade_date', 'open', 'high', 'low', 'close', 'vol', 'amount'],
              items: [
                ['600519.SH', '20261228', 10, 10, 10, 10, 100, 1000], // 合格
                ['600519.SH', '20180102', 12, 12, 12, 12, 100, 1000], // 越界错日
                ['000001.SZ', '20261229', 11, 11, 11, 11, 100, 1000], // 错股
                ['600519.SH', '20261230', 13, 13, 13, conflictPair[0], 100, 1000], // 冲突 1
                ['600519.SH', '20261230', 13, 13, 13, conflictPair[1], 100, 1000], // 冲突 2
                ['600519.SH', '20261231', 10, 10, 10, true, 100, 1000], // 异常类型
              ],
            },
          });
          const histBars = await md.readStockDailySeries({ tsCode: '600519.SH', startDate, endDate, market: 'cn' });
          assert.deepStrictEqual(histBars.map(r => [r.trade_date, r.close]), [['20261228', 10]], `readStockDailySeries 冲突顺序 ${conflictPair.join('->')} 必须仅保留合格行`);

          stubHttps({
            code: 0, msg: '',
            data: {
              fields: ['ts_code', 'trade_date', 'adj_factor'],
              items: [
                ['600519.SH', '20261228', 1.5],
                ['600519.SH', '20180102', 9.9],
                ['000001.SZ', '20261229', 2.2],
                ['600519.SH', '20261230', conflictPair[0]],
                ['600519.SH', '20261230', conflictPair[1]],
                ['600519.SH', '20261231', true],
              ],
            },
          });
          const histFactors = await md.readAdjustmentFactorSeries({ tsCode: '600519.SH', startDate, endDate });
          assert.deepStrictEqual(histFactors.map(r => [r.trade_date, r.adj_factor]), [['20261228', 1.5]], `readAdjustmentFactorSeries 冲突顺序 ${conflictPair.join('->')} 必须仅保留合格行`);

          stubHttps({
            code: 0, msg: '',
            data: {
              fields: ['ts_code', 'trade_date', 'pe', 'pe_ttm', 'pb', 'dv_ttm', 'total_mv', 'circ_mv'],
              items: [
                ['600519.SH', '20261228', 20, 20, 2, 3, 300, 300],
                ['600519.SH', '20180102', 20, 20, 8, 3, 300, 300],
                ['000001.SZ', '20261229', 20, 20, 1, 3, 300, 300],
                ['600519.SH', '20261230', 20, 20, conflictPair[0], 3, 300, 300],
                ['600519.SH', '20261230', 20, 20, conflictPair[1], 3, 300, 300],
                ['600519.SH', '20261231', 20, 20, true, 3, [500], 500],
              ],
            },
          });
          const histVals = await md.readStockValuationHistory({ tsCode: '600519.SH', startDate, endDate });
          assert.deepStrictEqual(histVals.map(r => [r.trade_date, r.pb, r.total_mv]), [['20261228', 2, 300]], `readStockValuationHistory 冲突顺序 ${conflictPair.join('->')} 必须仅保留合格行`);
        }

        // 4) 模拟课堂补采写入层防线（直接注入毒数据验证纵深防御）
        const { createPrecheckBackfillService } = require('../application/classroom/precheckBackfillService');
        const captured = { bars: null, factors: null, vals: null };
        const fakeSvc = createPrecheckBackfillService({});
        await fakeSvc.backfillSingleStock({
          inst: { canonical_code: '600519.SH', instrument_id: 999999 },
          startDate, endDate,
          deps: {
            marketDatasets: {
              readStockDailySeries: async () => [
                { ts_code: '600519.SH', trade_date: '20261228', close: 10, source_code: 'tushare' },
                { ts_code: '600519.SH', trade_date: '20180102', close: 12, source_code: 'tushare' },
                { ts_code: '000001.SZ', trade_date: '20261229', close: 11, source_code: 'tushare' },
                { ts_code: '600519.SH', trade_date: '20261230', close: 13, source_code: 'tushare' },
                { ts_code: '600519.SH', trade_date: '20261230', close: 42, source_code: 'tushare' },
                { ts_code: '600519.SH', trade_date: '20261231', close: true, source_code: 'tushare' },
              ],
              readAdjustmentFactorSeries: async () => [
                { ts_code: '600519.SH', trade_date: '20261228', adj_factor: 1.5, source_code: 'tushare' },
                { ts_code: '600519.SH', trade_date: '20261231', adj_factor: true, source_code: 'tushare' },
                { ts_code: '600519.SH', trade_date: '20261230', adj_factor: 2, source_code: 'tushare' },
                { ts_code: '600519.SH', trade_date: '20261230', adj_factor: 3, source_code: 'tushare' },
              ],
              readStockValuationHistory: async () => [
                { ts_code: '600519.SH', trade_date: '20261228', pb: 2, total_mv: 300, source_code: 'tushare' },
                { ts_code: '600519.SH', trade_date: '20261229', pb: true, total_mv: [500], source_code: 'tushare' },
                { ts_code: '600519.SH', trade_date: '20261230', pb: 13, total_mv: 300, source_code: 'tushare' },
                { ts_code: '600519.SH', trade_date: '20261230', pb: 42, total_mv: 300, source_code: 'tushare' },
              ],
            },
            referenceDatasets: { readSuspensions: async () => [] },
            stockProjection: {
              sourceIds: async () => ({ tushare: 1 }),
              upsertDailyBarsBatch: async (b) => { captured.bars = b; return b.length; },
              upsertAdjustmentFactorsBatch: async (b) => { captured.factors = b; return b.length; },
              upsertDailyValuationsBatch: async (b) => { captured.vals = b; return b.length; },
            },
            repo: { withTransaction: async (fn) => fn({}) },
            pbProjectionSync: null,
          },
        });
        assert.deepStrictEqual(captured.bars.map(b => [b.tradeDate, b.close]), [['2026-12-28', 10]], '课堂补采 barBatch 必须剔除错日/错股/冲突/异常类型');
        assert.deepStrictEqual(captured.factors.map(f => [f.tradeDate, f.adjFactor]), [['2026-12-28', 1.5]], '课堂补采 factorBatch 必须剔除冲突与 true');
        assert.deepStrictEqual(captured.vals.map(v => [v.tradeDate, v.pb, v.totalMarketCap]), [['2026-12-28', 2, 3000000]], '课堂补采 valBatch 必须剔除 pb=true / total_mv=[500] / 冲突');

        // 5) saveFullStockMarketPartition 范围与代码守卫（隔离事务回滚验证）
        const store = require('../services/convertibleBondAnalysisStore');
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const srcId = (await client.query(`SELECT source_id FROM ops.data_sources WHERE source_code='tushare' LIMIT 1`)).rows[0].source_id;
          const idA = (await client.query(`INSERT INTO core.instruments(canonical_code, name, asset_class, market, exchange_code, currency_code, status) VALUES ('990021.SH', 'R8A', 'stock', 'CN', 'SSE', 'CNY', 'listed') ON CONFLICT (canonical_code) DO UPDATE SET name=EXCLUDED.name RETURNING instrument_id`)).rows[0].instrument_id;
          const idB = (await client.query(`INSERT INTO core.instruments(canonical_code, name, asset_class, market, exchange_code, currency_code, status) VALUES ('990022.SZ', 'R8B', 'stock', 'CN', 'SZSE', 'CNY', 'listed') ON CONFLICT (canonical_code) DO UPDATE SET name=EXCLUDED.name RETURNING instrument_id`)).rows[0].instrument_id;
          const imap = new Map([['990021.SH', idA], ['990022.SZ', idB]]);
          await store.saveFullStockMarketPartition(
            client, imap,
            [
              { ts_code: '990021.SH', trade_date: '20261228', close: 10 },
              { ts_code: '990021.SH', trade_date: '20180102', close: 12 },
              { ts_code: '990022.SZ', trade_date: '20261229', close: 11 },
            ],
            [], srcId,
            [
              { ts_code: '990021.SH', trade_date: '20261228', adj_factor: 1.5 },
              { ts_code: '990021.SH', trade_date: '20261229', adj_factor: true },
            ],
            { expectedStartDate: startDate, expectedEndDate: endDate, expectedTsCode: '990021.SH' }
          );
          const dbBars = await client.query(`SELECT instrument_id, trade_date::text AS td, close::float AS close FROM market.daily_bars WHERE instrument_id = ANY($1::bigint[]) AND source_id=$2`, [[idA, idB], srcId]);
          assert.deepStrictEqual(dbBars.rows.map(r => [String(r.instrument_id), r.td, r.close]), [[String(idA), '2026-12-28', 10]]);
          const dbFactors = await client.query(`SELECT instrument_id, trade_date::text AS td, adj_factor::float AS af FROM market.adjustment_factors WHERE instrument_id = ANY($1::bigint[]) AND source_id=$2`, [[idA, idB], srcId]);
          assert.deepStrictEqual(dbFactors.rows.map(r => [String(r.instrument_id), r.td, r.af]), [[String(idA), '2026-12-28', 1.5]]);
          await client.query('ROLLBACK');
        } finally {
          await client.query('ROLLBACK').catch(() => {});
          client.release();
        }
      } finally {
        adapterMod.resolveStockDaily = origDaily;
        adapterMod.resolveCnCompanyProfiles = origProfile;
        adapterMod.resolveValuationSeriesDetailed = origValSeries;
        https.request = origRequest;
        extApiCfg.getProviderRuntime = origGetRuntime;
        if (origTsToken === undefined) delete process.env.TUSHARE_TOKEN;
        else process.env.TUSHARE_TOKEN = origTsToken;
      }
    });

    await test('F-05 DB：ensureTsDaily 混合批次仅写入匹配目标交易日的行情，错日 2018-01-02 不入库不返回', async () => {
      const { tsDateStr } = require('../services/tushareFormat');
      const todayYmd = tsDateStr(new Date());
      const testCodes = ['600519.SH', '600520.SH', '600521.SH', '600522.SH', '600523.SH'];
      const md = require('../dataAccess/marketDatasets');
      const origDaily = md.readStockDailyByDate;
      const origRt = md.readRealtimeQuotes;
      md.readRealtimeQuotes = async () => new Map();
      md.readStockDailyByDate = async () => [
        { ts_code: '600519.SH', trade_date: '20180102', close: 10, pct_chg: 1 },
        { ts_code: '600520.SH', trade_date: todayYmd, close: 11, pct_chg: 2 },
        { ts_code: '600521.SH', trade_date: '20180102', close: 12, pct_chg: 1 },
        { ts_code: '600522.SH', trade_date: todayYmd, close: 13, pct_chg: 3 },
        { ts_code: '600523.SH', trade_date: '20180102', close: 14, pct_chg: 1 },
      ];
      try {
        await pool.query(`DELETE FROM market_quote_cache WHERE source='tushare_daily' AND symbol = ANY($1::text[])`, [testCodes]);
        // 清空其他可能影响 loadDailyCache 判定新鲜度的旧行，确保走 ensureTsDaily 拉取分支
        const marketRepo = require('../repositories/marketRepository');
        const origSelectCache = marketRepo.select_market_quote_cache;
        marketRepo.select_market_quote_cache = async () => ({ rows: [] });
        try {
          delete require.cache[require.resolve('../services/market')];
          const market = require('../services/market');
          const batch = await market.fetchQuotesByCodes(testCodes, { caller: 'test:f05-date-mix' });
          assert.strictEqual(batch['600519.SH'].price, null, '错日 600519 不得返回');
          assert.strictEqual(batch['600520.SH'].price, 11, '正日 600520 应返回 11');
          assert.strictEqual(batch['600521.SH'].price, null, '错日 600521 不得返回');
          assert.strictEqual(batch['600522.SH'].price, 13, '正日 600522 应返回 13');
          assert.strictEqual(batch['600523.SH'].price, null, '错日 600523 不得返回');

          const dbRows = await pool.query(
            `SELECT symbol, price::float AS price FROM market_quote_cache WHERE source='tushare_daily' AND symbol = ANY($1::text[]) ORDER BY symbol`,
            [testCodes]
          );
          assert.deepStrictEqual(
            dbRows.rows,
            [{ symbol: '600520.SH', price: 11 }, { symbol: '600522.SH', price: 13 }],
            `DB 缓存只能包含匹配日期的 2 条，实际=${JSON.stringify(dbRows.rows)}`
          );
        } finally {
          marketRepo.select_market_quote_cache = origSelectCache;
        }
      } finally {
        md.readStockDailyByDate = origDaily;
        md.readRealtimeQuotes = origRt;
        await pool.query(`DELETE FROM market_quote_cache WHERE source='tushare_daily' AND symbol = ANY($1::text[])`, [testCodes]).catch(() => {});
      }
    });

    await test('F-02 DB：理杏仁纯空格指标、600519.HK 市场错配、2018 陈旧日期均拒绝恢复', async () => {
      const nfSrc = 'lixinger_official:cn.company.fundamental.non_financial';
      const origLxToken = process.env.LIXINGER_TOKEN;
      process.env.LIXINGER_TOKEN = LX_TOKEN;
      const lixingerOfficial = require('../services/lixingerOfficial');
      try {
        for (const [label, rows] of [
          ['纯空格 pe_ttm', [{ stockCode: '600519', date: '2026-12-30', pe_ttm: '   ' }]],
          ['市场错配 600519.HK', [{ stockCode: '600519.HK', date: '2026-12-30', pe_ttm: 25.1 }]],
          ['陈旧日期 2018-01-02', [{ stockCode: '600519', date: '2018-01-02', pe_ttm: 25.1 }]],
        ]) {
          await seedOpenCircuit(nfSrc, '*', LX_FP);
          const r = await probeExpiredCircuits({
            force: true,
            now: new Date('2026-12-31T01:00:00+08:00'),
            deps: {
              lixingerToken: LX_TOKEN,
              loadExpiredOpenCircuits: async () => [{ source: nfSrc, api_name: '*', token_fingerprint: LX_FP, state: 'open' }],
              callLixingerEndpoint: (key, params, opts) => lixingerOfficial.callEndpoint(key, params, {
                ...opts,
                fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ code: 1, message: 'success', data: rows }) }),
              }),
            },
          });
          assert.strictEqual(r.recovered, 0, `${label} 不得恢复`);
          const after = await readCircuitState(nfSrc, '*', LX_FP);
          assert.strictEqual(after.state, 'open', `${label} 必须保持 open`);
          assert.strictEqual(after.last_success_at, null);
        }
      } finally {
        if (origLxToken === undefined) delete process.env.LIXINGER_TOKEN;
        else process.env.LIXINGER_TOKEN = origLxToken;
      }
    });

    await test('F-04 DB：冷启动首次访问 getCalendarVersion 也能失效其他业务预热的旧 HK 日历缓存', async () => {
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
        // 先重置指数服务内存水位（模拟首次访问指数概览）
        mci.resetRefreshCooldownForTest();
        invalidateMarketStateCache({ market: 'HK', businessDate: testDate });
        await pool.query(
          `INSERT INTO market.trade_calendar (exchange, trade_date, is_open, source_code, raw_payload, ingested_at)
           VALUES ('HKEX', $1::date, true, 'hkex_official_schedule', '{"official_schedule":{"is_open":true,"session_type":"full_day","close_time":"16:10","source":"hkex_official_schedule"}}'::jsonb, '2026-12-30T01:00:00Z'::timestamptz)
           ON CONFLICT (exchange, trade_date) DO UPDATE SET
             is_open=true, source_code=EXCLUDED.source_code, raw_payload=EXCLUDED.raw_payload, ingested_at=EXCLUDED.ingested_at`,
          [testDate]
        );
        // 其他业务提前预热了旧的 full_day 缓存
        const pre = await getMarketState({ market: 'HK', businessDate: testDate, time: '10:00' });
        assert.strictEqual(pre.sessionType, 'full_day');
        // 后台改库为半日市
        await pool.query(
          `UPDATE market.trade_calendar
              SET raw_payload='{"official_schedule":{"is_open":true,"session_type":"half_day","close_time":"12:10","source":"hkex_official_schedule"}}'::jsonb,
                  ingested_at='2026-12-30T03:00:00Z'::timestamptz
            WHERE exchange='HKEX' AND trade_date=$1::date`,
          [testDate]
        );
        // 首次调用 getCalendarVersion 必须立即失效旧缓存！
        await mci.getCalendarVersion({ today: '2026-12-30' });
        const after = await getMarketState({ market: 'HK', businessDate: testDate, time: '10:00' });
        assert.strictEqual(after.sessionType, 'half_day', '首次取得日历版本也必须失效预热的旧市场状态缓存');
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

    await test('F-09 DB 双连接并发交错：解除隔离锁住 GLOBAL 分区时，另一连接标记过期必须被阻塞', async () => {
      const targetDate = '2098-06-16';
      const fakeUser = 'test_f09_lock_user';
      const fakeAcct = 'test_f09_lock_acct';
      const fakeAcctId = '00000000-0000-0000-0000-00000000f091';
      const navReplayRepo = require('../repositories/navReplayRepository');
      const client2 = await pool.connect();
      try {
        await pool.query(
          `INSERT INTO ops.dataset_partitions
             (dataset_code, scope_key, partition_key, status, data_as_of, published_at, is_stale, row_count, diagnostics)
           VALUES ('nav_snapshot', 'GLOBAL', $1::date, 'published', $1::date, now(), false, 7, '{"quality_status":"passed"}'::jsonb)
           ON CONFLICT (dataset_code, scope_key, partition_key) DO UPDATE SET
             status='published', is_stale=false, diagnostics='{"quality_status":"passed"}'::jsonb, published_at=now()`,
          [targetDate]
        );
        await pool.query(
          `INSERT INTO ops.nav_reconcile_quarantine
             (account_id, username, account_name, from_date, to_date, quarantined, mismatch_count, alert_scope)
           VALUES ($1, $2, $3, $4::date, $4::date, true, 1, $5)
           ON CONFLICT (account_id) DO UPDATE SET quarantined=true, mismatch_count=1, updated_at=now()`,
          [fakeAcctId, fakeUser, fakeAcct, targetDate, `nav_reconcile:${fakeAcctId}`]
        );
        const qRec = await navReplayRepo.readQuarantineRecord(fakeAcctId);
        const preDigest = await navReplayRepo.readAccountNavDigest(fakeUser, fakeAcct, targetDate);
        let concurrentBlockedCode = null;
        await navReplayRepo.clearAccountQuarantineIfUnchanged({
          accountId: fakeAcctId,
          username: fakeUser,
          accountName: fakeAcct,
          targetDate,
          expectedDigest: preDigest,
          expectedUpdatedAtToken: qRec.updated_at_token,
          expectedQuarantinedAtToken: qRec.quarantined_at_token,
          diagnostics: { clearedOnDate: targetDate, checkedDays: 1 },
          checkPartitionFn: async () => {
            // 在事务持有 GLOBAL 分区 FOR SHARE 锁期间，另开独立连接尝试标记过期 → 必须被锁超时拦截！
            await client2.query("SET lock_timeout = '300ms'");
            try {
              await client2.query(
                `UPDATE ops.dataset_partitions SET is_stale=true
                  WHERE dataset_code='nav_snapshot' AND scope_key='GLOBAL' AND partition_key=$1::date`,
                [targetDate]
              );
            } catch (err) {
              concurrentBlockedCode = err && err.code;
            }
            return true;
          },
        });
        assert.strictEqual(concurrentBlockedCode, '55P03', `解除隔离锁内并发篡改 GLOBAL 分区必须触发锁超时(55P03)，实际=${concurrentBlockedCode}`);
      } finally {
        client2.release();
        await pool.query(`DELETE FROM ops.nav_reconcile_quarantine WHERE account_id=$1`, [fakeAcctId]).catch(() => {});
        await pool.query(`DELETE FROM ops.dataset_partitions WHERE dataset_code='nav_snapshot' AND scope_key='GLOBAL' AND partition_key=$1::date`, [targetDate]).catch(() => {});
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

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

    await test('F-01 全 25 个 Tushare 探测接口矩阵 + 期间错配/[1]数组/脏日期/业务入口无效价格拦截', async () => {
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
      for (const api of allApis) {
        const spec = TUSHARE_TEST_PROBES[api];
        const fields = spec.fields.split(',').map(f => f.trim());
        const okRow = validSamples[api];
        assert.ok(okRow && okRow.length === fields.length, `缺少有效样本: ${api}`);
        assert.doesNotThrow(
          () => validateTushareProbeResult(api, { data_count: 1, returned_data: { fields, items: [okRow] } }),
          `接口 ${api} 的有效样本应当通过校验`
        );
        // 仅保留识别信息、清空所有关键业务字段 → 必须拒绝！
        const strippedRow = okRow.map((v, i) => (idFields.has(fields[i]) ? v : null));
        assert.throws(
          () => validateTushareProbeResult(api, { data_count: 1, returned_data: { fields, items: [strippedRow] } }),
          `接口 ${api} 清空关键业务字段后必须拒绝恢复`
        );
      }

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
      const origRequest = https.request;
      const origTsToken = process.env.TUSHARE_TOKEN;
      process.env.TUSHARE_TOKEN = TS_TOKEN;
      const extApiCfg = require('../services/externalApiConfig');
      const origGetRuntime = extApiCfg.getProviderRuntime;
      extApiCfg.getProviderRuntime = async () => ({ provider: 'tushare', primary: TS_TOKEN, backup: '', mode: 'primary' });
      https.request = (url, opts, cb) => {
        const req = new EventEmitter();
        req.write = () => {}; req.destroy = () => {};
        req.end = () => {
          const res = new EventEmitter();
          res.statusCode = 200; res.setEncoding = () => {};
          cb(res);
          process.nextTick(() => {
            res.emit('data', JSON.stringify({ code: 0, msg: '', data: { fields: ['ts_code', 'trade_date', 'close'], items: [['000001.SZ', '20200102', -1], ['000001.SZ', '20200103', true]] } }));
            res.emit('end');
          });
        };
        return req;
      };
      try {
        delete require.cache[require.resolve('../services/tushare')];
        const tushare = require('../services/tushare');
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

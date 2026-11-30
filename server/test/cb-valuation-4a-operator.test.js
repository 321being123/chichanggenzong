'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runDailyValuation, latestUsableTradeDateFromFacts } = require('../services/convertibleBondValuationSync');

const root = path.join(__dirname, '..', '..');
const inferSrc = fs.readFileSync(path.join(root, 'server', 'scripts', 'cb_valuation_infer.py'), 'utf8');
const refreshSrc = fs.readFileSync(path.join(root, 'server', 'jobs', 'convertibleBondRefresh.js'), 'utf8');

// 1. 静态边界：4A 纯算子零 DB、零环境加载、零游标控制；Job 不再直接 execFile Python
assert.equal(/psycopg2|db_connect|load_env|sync_cursors|urllib|requests/.test(inferSrc), false,
  'cb_valuation_infer.py 不得包含 DB 连接、游标更新或网络库');
assert.equal(refreshSrc.includes('convertibleBondValuation.py'), false,
  'convertibleBondRefresh.js 不得再直接探测并 execFile convertibleBondValuation.py');
assert.ok(refreshSrc.includes('convertibleBondValuationSync'),
  'convertibleBondRefresh.js 必须通过 convertibleBondValuationSync 调度');

// 2. latestUsableTradeDateFromFacts 覆盖率门禁（>= 80%）
assert.equal(
  latestUsableTradeDateFromFacts([
    { trade_date: '2026-11-18', close: 110, conversion_value: 95 },
    { trade_date: '2026-11-19', close: null, conversion_value: 95 },
    { trade_date: '2026-11-19', close: null, conversion_value: 95 },
    { trade_date: '2026-11-19', close: 112, conversion_value: 96 },
  ]),
  '2026-11-18'
);

// 3. Node 编排器契约：Python 只返回 JSON，Node 在单一事务内落库、处理预警状态机并推进游标
(async () => {
  const calls = [];
  const fakeRepo = {
    async readActiveModel() {
      return { model_version: 'cb-v1', model_file_rel_path: 'cb-v1', model_sha256: 'abc', yearly_metadata: {} };
    },
    async readDailyFacts() {
      return [
        { instrument_id: 1, ts_code: '110001.SH', trade_date: '2026-11-18', close: 120, conversion_value: 100 },
        { instrument_id: 1, ts_code: '110001.SH', trade_date: '2026-11-19', close: 121, conversion_value: 101 },
      ];
    },
    async readValuationGapDates() { return ['2026-11-18']; },
    async readValuationCursor() { return '2026-11-17'; },
    async readLatestSafetyRecords() { return []; },
    async readHistoricalSafetyRecordsAsOf() { return []; },
    async readRatingsRows() { return []; },
    async readBondProfiles({ historical }) {
      calls.push({ op: 'readBondProfiles', historical });
      return {};
    },
    async readAlertContext() {
      return { prevSnapshots: {}, latestMarket: '2026-11-19', marketCycle: '均衡', prevMarketCycle: '均衡', activeAlerts: {} };
    },
    async readPreviousValuationCount() { return 0; },
    async upsertValuationDailyRows(_tx, rows) {
      calls.push({ op: 'upsertDaily', date: rows[0]?.trade_date, count: rows.length });
      return rows.length;
    },
    async applyAlertTransitions(_tx, transitions) {
      calls.push({ op: 'applyAlerts', count: transitions.length });
    },
    async advanceValuationCursor(_tx, tradeDate, { monotonic }) {
      calls.push({ op: 'advanceCursor', tradeDate, monotonic });
    },
  };

  const fakeRunner = async ({ script, stdinPayload, outputSchema }) => {
    assert.ok(script.endsWith('cb_valuation_infer.py'));
    assert.deepEqual(stdinPayload.backfill_dates, ['2026-11-18', '2026-11-19']);
    assert.equal(stdinPayload.target_date, '2026-11-19');
    return outputSchema.parse({
      ok: true,
      target_date: '2026-11-19',
      backfill_batches: [{
        trade_date: '2026-11-18',
        is_historical: true,
        rows: [{ trade_date: '2026-11-18', instrument_id: 1, model_version: 'cb-v1', fair_price: 118, data_status: '完整' }],
      }],
      target_rows: [{ trade_date: '2026-11-19', instrument_id: 1, model_version: 'cb-v1', fair_price: 119, data_status: '完整' }],
      alert_transitions: [{
        action: 'trigger',
        instrument_id: 1,
        trade_date: '2026-11-19',
        alert_type: '估值进入高位',
        alert_level: '关注',
        previous_state: '合理',
        current_state: 'p80',
        trigger_payload: { valuation_percentile: 85 },
        model_version: 'cb-v1',
        is_active: true,
      }],
    });
  };

  const fakeTx = async (fn) => fn({ query: async () => ({ rows: [] }) });
  const res = await runDailyValuation('manual', '2026-11-19', {
    repository: fakeRepo,
    runPythonOperator: fakeRunner,
    withTransaction: fakeTx,
  });

  assert.equal(res.ok, true);
  assert.equal(res.targetDate, '2026-11-19');
  assert.equal(res.backfillCount, 1);
  assert.equal(res.alertTransitionCount, 1);
  assert.ok(calls.some((c) => c.op === 'readBondProfiles' && c.historical === true));
  assert.ok(calls.some((c) => c.op === 'readBondProfiles' && c.historical === false));
  assert.ok(calls.some((c) => c.op === 'advanceCursor' && c.tradeDate === '2026-11-18' && c.monotonic === true));
  assert.ok(calls.some((c) => c.op === 'advanceCursor' && c.tradeDate === '2026-11-19' && c.monotonic === false));
  console.log('cb-valuation-4a-operator.test.js 通过');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

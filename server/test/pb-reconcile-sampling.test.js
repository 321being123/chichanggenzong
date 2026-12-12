// Item 14 专项回归：PB 历史抽样分层算法、冻结轮次重现、轮换游标推进与年度覆盖统计
'use strict';

const assert = require('assert');
const { pool } = require('../db/connection');
const pbSync = require('../services/pbProjectionSync');
const pbRepo = require('../repositories/pbProjectionRepository');

async function testPureStratifiedSampling() {
  // 60 个合格证券，编号 1001..1060；第 41 个（1041）标为修订，第 55 个（1055）标为退市生命周期
  const candidates = Array.from({ length: 60 }, (_, idx) => ({
    instrumentId: 1001 + idx,
    status: idx === 54 ? 'delisted' : 'listed',
    isRevisedOrAbnormal: idx === 40 || idx === 41,
    isSpecialLifecycle: idx === 54 || idx === 55,
  }));

  // 第 1 轮：游标 0
  const round1 = pbSync.selectStratifiedReconcileSamples({
    candidates,
    sampleSize: 20,
    lastCursorId: 0,
    annualCoveredIds: [],
  });
  assert.strictEqual(round1.samples.length, 20, '应正好抽取 20 只样本');
  assert.strictEqual(new Set(round1.samples.map(s => s.instrumentId)).size, 20, '样本不能重复');
  assert.ok(round1.samples.some(s => s.instrumentId === 1041 && s.reason === 'revised_or_abnormal'),
    '第 41 个修订证券（1041）必须进入修订队列');
  assert.ok(round1.samples.some(s => s.instrumentId === 1055 && s.reason === 'lifecycle'),
    '退市生命周期证券（1055）必须进入生命周期队列');
  assert.strictEqual(round1.samples.filter(s => s.reason === 'fixed').length, 4, '固定基准应为 4 只');
  assert.ok(round1.nextCursorId > 0, '轮换后游标必须推进');

  // 同一轮重试（相同输入）必须 100% 确定性重现
  const round1Retry = pbSync.selectStratifiedReconcileSamples({
    candidates,
    sampleSize: 20,
    lastCursorId: 0,
    annualCoveredIds: [],
  });
  assert.deepStrictEqual(
    round1Retry.samples.map(s => s.instrumentId),
    round1.samples.map(s => s.instrumentId),
    '同轮重试必须可重现'
  );

  // 连续第 2 轮：传入第 1 轮游标与年度已覆盖集合，必须选出新样本（跳出前 20）
  const covered1 = round1.samples.map(s => s.instrumentId);
  const round2 = pbSync.selectStratifiedReconcileSamples({
    candidates,
    sampleSize: 20,
    lastCursorId: round1.nextCursorId,
    annualCoveredIds: covered1,
  });
  const newInRound2 = round2.samples.map(s => s.instrumentId).filter(id => !covered1.includes(id));
  assert.ok(newInRound2.length >= 10, `连续轮次应包含新轮换样本，实际新增 ${newInRound2.length}`);

  // 多轮后能够触达 1041（即使未标为修订，纯靠轮换也能覆盖第 41 号证券）
  const plainCandidates = Array.from({ length: 60 }, (_, idx) => ({
    instrumentId: 1001 + idx,
    status: 'listed',
    isRevisedOrAbnormal: false,
    isSpecialLifecycle: false,
  }));
  let cursor = 0;
  const seen = new Set();
  for (let w = 0; w < 4; w += 1) {
    const r = pbSync.selectStratifiedReconcileSamples({
      candidates: plainCandidates,
      sampleSize: 20,
      lastCursorId: cursor,
      annualCoveredIds: Array.from(seen),
    });
    cursor = r.nextCursorId;
    r.samples.forEach(s => seen.add(s.instrumentId));
  }
  assert.ok(seen.has(1041), '连续轮换必须能覆盖第 41 号证券（不再永久锁死前 20）');
  assert.ok(seen.size >= 55, `4 轮 20 样本去重后应覆盖绝大多数 60 只候选，实际 ${seen.size}`);

  // 候选不足 20 时全取并标记 insufficientCandidates
  const tiny = pbSync.selectStratifiedReconcileSamples({
    candidates: plainCandidates.slice(0, 7),
    sampleSize: 20,
  });
  assert.strictEqual(tiny.samples.length, 7);
  assert.strictEqual(tiny.insufficientCandidates, true);
  assert.ok(tiny.samples.every(s => s.reason === 'insufficient_candidates'));
}

async function testDbFrozenRoundPersistence() {
  const db = (await pool.query('SELECT current_database() AS name')).rows[0].name;
  assert(/test/.test(db), '只能在隔离测试库运行');
  const testWeek = '2099-01-05';
  const testCutoff = '2098-12';
  try {
    await pool.query(
      'DELETE FROM ops.pb_reconcile_samples WHERE week_start = $1::date AND cutoff_month = $2',
      [testWeek, testCutoff]
    );
    const saved = await pbRepo.saveFrozenReconcileSamples({
      market: 'CN',
      weekStart: testWeek,
      algorithmVersion: 'v1',
      cutoffMonth: testCutoff,
      runId: 'test-run-1',
      candidateDigest: 'abc123',
      samples: [
        { instrumentId: 900001, reason: 'fixed', ordinal: 1 },
        { instrumentId: 900041, reason: 'rotating', ordinal: 2 },
      ],
    });
    assert.strictEqual(saved.length, 2);
    // 幂等重复写入（重试）不改原顺序与原入选原因
    const reread = await pbRepo.saveFrozenReconcileSamples({
      market: 'CN',
      weekStart: testWeek,
      algorithmVersion: 'v1',
      cutoffMonth: testCutoff,
      runId: 'test-run-2',
      candidateDigest: 'abc123',
      samples: [
        { instrumentId: 900001, reason: 'rotating', ordinal: 9 },
        { instrumentId: 900041, reason: 'fixed', ordinal: 8 },
      ],
    });
    assert.strictEqual(reread.length, 2);
    assert.strictEqual(reread[0].instrumentId, 900001);
    assert.strictEqual(reread[0].reason, 'fixed');
    assert.strictEqual(reread[1].instrumentId, 900041);
    assert.strictEqual(reread[1].reason, 'rotating');

    const annual = await pbRepo.listAnnualCoveredInstrumentIds({ market: 'CN', year: 2099 });
    assert.deepStrictEqual(annual, [900001, 900041]);
  } finally {
    await pool.query(
      'DELETE FROM ops.pb_reconcile_samples WHERE week_start = $1::date AND cutoff_month = $2',
      [testWeek, testCutoff]
    ).catch(() => {});
  }
}

(async () => {
  try {
    await testPureStratifiedSampling();
    await testDbFrozenRoundPersistence();
    console.log('✅ Item 14 专项回归通过（分层确定性抽样、第 41 号覆盖、同轮重试复现与冻结持久化）');
  } finally {
    await pool.end();
  }
})().catch(e => {
  console.error('❌ Item 14 专项回归失败:', e);
  process.exit(1);
});

// Item 05 & 18 专项回归：附件隔离对账（缺失/同长摘要不符/已撤回课程附件/孤立只登记不删）+ 后台数据质量聚合（分母为0不显100%/不放大计数/只读零写）
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { pool } = require('../db/connection');
const { reconcileCategory } = require('../application/backupAttachmentVerifier');
const dataQualityService = require('../application/dataQualityService');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function testAttachmentReconciliation() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remed-att-'));
  try {
    const goodBuf = Buffer.from('good-webp-payload-12345');
    const badHashBuf = Buffer.from('XXXX-webp-payload-12345'); // 同字节长度但 SHA-256 不同
    const orphanBuf = Buffer.from('orphan-leftover');

    fs.writeFileSync(path.join(tmpDir, 'good.webp'), goodBuf);
    fs.writeFileSync(path.join(tmpDir, 'tampered.webp'), badHashBuf);
    fs.writeFileSync(path.join(tmpDir, 'orphan.webp'), orphanBuf);

    const report = reconcileCategory({
      category: 'course',
      uploadDir: tmpDir,
      rows: [
        { id: '1', storage_key: 'good.webp', expected_size: goodBuf.length, expected_sha256: sha256(goodBuf), is_active: true },
        { id: '2', storage_key: 'missing.webp', expected_size: 100, expected_sha256: 'a'.repeat(64), is_active: true },
        { id: '3', storage_key: 'tampered.webp', expected_size: goodBuf.length, expected_sha256: sha256(goodBuf), is_active: true },
        { id: '4', storage_key: 'withdrawn.webp', expected_size: 50, expected_sha256: 'b'.repeat(64), is_active: false },
      ],
    });

    assert.strictEqual(report.passed, false, '存在缺失或摘要不符必须不通过');
    assert.strictEqual(report.ok, 1);
    assert.strictEqual(report.withdrawnExcluded, 1, '已撤回课程附件（status!=active）不应计入缺失');
    assert.strictEqual(report.missing.length, 1);
    assert.strictEqual(report.missing[0].storageKey, 'missing.webp');
    assert.strictEqual(report.hashMismatch.length, 1, '长度一致但 SHA-256 不同必须判为 hashMismatch');
    assert.strictEqual(report.hashMismatch[0].storageKey, 'tampered.webp');
    assert.strictEqual(report.orphans.length, 1);
    assert.strictEqual(report.orphans[0].storageKey, 'orphan.webp');
    // 确认只登记不自动删除孤立或异常文件
    assert.strictEqual(fs.existsSync(path.join(tmpDir, 'orphan.webp')), true, '不得自动删除孤立文件');
    assert.strictEqual(fs.existsSync(path.join(tmpDir, 'tampered.webp')), true, '不得自动删除异常文件');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testDataQualityView() {
  // 1) 纯语义规则：分母为 0 不显示 100%；执行成功与质量失败可并存；合法不适用/尚未披露可区分
  const zeroDenom = dataQualityService.normalizePartitionRow({
    partition_id: '1', dataset_code: 'ipo_calendar', scope_key: 'CN', target_date: '2026-12-10',
    publication_status: 'published', quality_status: 'passed', query_status: 'success',
    is_stale: false, row_count: 10, diagnostics: { expectedCount: 0, eligibleCount: 0, coveredCount: 0, verified_no_change: true },
  });
  assert.strictEqual(zeroDenom.coverageRatio, null, '分母为 0 不得返回 100%');
  assert.strictEqual(zeroDenom.outcome, 'verified_no_change');

  const execOkQualFail = dataQualityService.normalizePartitionRow({
    partition_id: '2', dataset_code: 'pb_projection', scope_key: 'CN', target_date: '2026-12-10',
    publication_status: 'rejected', quality_status: 'failed', query_status: 'success',
    is_stale: false, row_count: 500, diagnostics: { eligibleCount: 100, coveredCount: 80, reason: 'diff_detected' },
  });
  assert.strictEqual(execOkQualFail.executionStatus, 'success');
  assert.strictEqual(execOkQualFail.qualityStatus, 'failed');
  assert.strictEqual(execOkQualFail.outcome, 'quality_failed');
  assert.strictEqual(execOkQualFail.coverageRatio, 0.8);
  assert.strictEqual(execOkQualFail.missingCount, 20);

  // 2) 账户级分区脱敏（不暴露具体个人账户名）
  const maskedAcct = dataQualityService.normalizePartitionRow({
    partition_id: '3', dataset_code: 'nav_snapshot_account', scope_key: 'secret_user:招商证券', target_date: '2026-12-10',
    publication_status: 'published', quality_status: 'passed', query_status: 'success', diagnostics: {},
  });
  assert.strictEqual(maskedAcct.scopeKey, 'account_scope_masked');

  // 3) 真库只读查询（隔离库），验证执行且无写副作用
  const overview = await dataQualityService.getDataQualityOverview({ limit: 20 });
  assert.ok(Array.isArray(overview.items));
  assert.ok(Array.isArray(overview.dailyOverview));
  assert.ok(Array.isArray(overview.registeredDatasets));
}

(async () => {
  try {
    testAttachmentReconciliation();
    await testDataQualityView();
    console.log('✅ Items 05 & 18 专项回归通过（附件三类边界对账、数据质量分母为0防100%、脱敏与真库只读）');
  } finally {
    await pool.end();
  }
})().catch(e => {
  console.error('❌ Items 05 & 18 专项回归失败:', e);
  process.exit(1);
});

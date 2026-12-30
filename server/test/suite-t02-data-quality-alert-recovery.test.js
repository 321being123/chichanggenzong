// @test-tier: pure
'use strict';

/**
 * T02 数据质量与告警恢复测试（10 个业务场景）
 *
 * 直接调用真实 jobAlertMailer（verifyAlertScope / classifyAlertDisposition /
 * alertEvidencePolicy）与 datasetPartitionRegistry.isPublishedDatasetEvidence，
 * 覆盖完整故障生命周期矩阵。
 */

const assert = require('assert');
const {
  verifyAlertScope,
  classifyAlertDisposition,
  alertEvidencePolicy,
  ALERT_EVIDENCE_POLICIES,
  parseAlertScope,
} = require('../services/jobAlertMailer');
const { isPublishedDatasetEvidence } = require('../services/datasetPartitionRegistry');
const { createSuiteTracker } = require('./lib/businessCoverage');

function makeAlert(overrides = {}) {
  return {
    alert_id: 1001,
    alert_type: 'source_contract',
    scope_type: 'source_endpoint',
    scope_key: 'lixinger:cn/company/fundamental',
    job_code: 'cn_stock_eod_sync',
    business_date: '2026-12-28',
    last_seen_at: '2026-12-28T10:00:00.000Z',
    status: 'sent',
    ...overrides,
  };
}

async function main() {
  const tracker = createSuiteTracker('T02', '数据质量与告警恢复');

  // 1. 昨天成功，今天失败：最新一次失败必须保持告警
  await tracker.runScenario('yesterday_success_today_failure_stays_open', async () => {
    const alert = makeAlert({ last_seen_at: '2026-12-28T10:00:00.000Z' });
    const res = await verifyAlertScope(alert, async (sql) => {
      if (sql.includes('contract')) {
        return {
          rows: [
            { api_name: 'cn/company/fundamental', contract_ok: false, checked_at: '2026-12-28T11:00:00.000Z' },
            { api_name: 'cn/company/fundamental', contract_ok: true, checked_at: '2026-12-27T11:00:00.000Z' },
          ],
        };
      }
      return { rows: [{ api_name: 'cn/company/fundamental', state: 'closed', last_success_at: '2026-12-28T11:05:00.000Z' }] };
    });
    assert.strictEqual(res.recovered, false, '昨天成功不能关闭今天的失败告警');
    assert.strictEqual(res.reason, 'latest_contract_verification_failed');
  });

  // 2. 同一业务日先成功后失败（旧成功记录早于新故障）：严禁错误恢复
  await tracker.runScenario('same_day_success_before_failure_stays_open', async () => {
    const alert = makeAlert({ last_seen_at: '2026-12-28T12:00:00.000Z' });
    const res = await verifyAlertScope(alert, async (sql) => {
      if (sql.includes('contract')) {
        return {
          rows: [
            { api_name: 'cn/company/fundamental', contract_ok: true, checked_at: '2026-12-28T09:00:00.000Z' },
          ],
        };
      }
      return { rows: [{ api_name: 'cn/company/fundamental', state: 'closed', last_success_at: '2026-12-28T09:00:00.000Z' }] };
    });
    assert.strictEqual(res.recovered, false, '早于告警 last_seen_at 的旧成功记录严禁关闭新故障');
    assert.strictEqual(res.reason, 'contract_reverify_not_newer_than_alert');
  });

  // 3. 任务成功但数据质量失败：data_quality 告警必须保持开启
  await tracker.runScenario('job_ok_but_quality_failed_keeps_alert', async () => {
    const alert = makeAlert({
      alert_type: 'data_quality',
      scope_type: 'dataset',
      scope_key: 'repo_daily_rates:CN:2026-12-28',
    });
    const res = await verifyAlertScope(alert, async () => ({
      rows: [{
        dataset_code: 'repo_daily_rates',
        scope_key: 'CN',
        partition_key: '2026-12-28',
        status: 'published',
        is_stale: false,
        diagnostics: { quality_status: 'failed', query_status: 'passed' },
      }],
    }));
    assert.strictEqual(res.recovered, false, 'quality_status=failed 的分区不得关闭 data_quality 告警');
    assert.strictEqual(isPublishedDatasetEvidence({
      status: 'published', is_stale: false, diagnostics: { quality_status: 'passed', query_status: 'failed' },
    }, 'stock_daily'), false, 'query_status=failed 时即使质量字段为 passed 也不得视为恢复证据');
  });

  // 4. 数据日期正确但为空且无证明（partial_published / stale / rejected）
  await tracker.runScenario('empty_or_partial_partition_without_proof_keeps_alert', async () => {
    assert.strictEqual(isPublishedDatasetEvidence({
      status: 'partial_published', is_stale: false, diagnostics: { quality_status: 'passed' },
    }, 'nav_snapshot'), false, 'partial_published 不得关闭告警');
    assert.strictEqual(isPublishedDatasetEvidence({
      status: 'published', is_stale: true, diagnostics: { quality_status: 'passed' },
    }, 'nav_snapshot'), false, 'stale 分区不得关闭告警');
    assert.strictEqual(isPublishedDatasetEvidence({
      status: 'published', is_stale: false, diagnostics: { query_status: 'empty_unverified' },
    }, 'stock_daily'), false, '未通过的 query_status 不得放行');
  });

  // 5. A 股恢复，港股仍失败：只允许关闭 A 股作用域告警
  await tracker.runScenario('cn_recovered_hk_failed_isolated_by_scope', async () => {
    const cnAlert = makeAlert({
      alert_type: 'data_quality', scope_type: 'dataset', scope_key: 'stock_selection_inputs_cn:CN:2026-12-28',
    });
    const hkAlert = makeAlert({
      alert_type: 'data_quality', scope_type: 'dataset', scope_key: 'stock_selection_inputs_hk:HK:2026-12-28',
    });
    const db = async (_sql, params) => {
      const code = params[0];
      if (code === 'stock_selection_inputs_cn') {
        return {
          rows: [{
            status: 'published',
            is_stale: false,
            published_at: '2026-12-28T11:00:00.000Z',
            diagnostics: { quality_status: 'passed', query_status: 'passed' },
          }],
        };
      }
      return {
        rows: [{
          status: 'partial_published',
          is_stale: false,
          published_at: '2026-12-28T11:00:00.000Z',
          diagnostics: { quality_status: 'failed' },
        }],
      };
    };
    assert.strictEqual((await verifyAlertScope(cnAlert, db)).recovered, true, 'A 股恢复应关闭 A 股告警');
    assert.strictEqual((await verifyAlertScope(hkAlert, db)).recovered, false, '港股未恢复必须保持港股告警');
  });

  // 6. 一个阶段恢复，其他阶段失败：data_quality 不允许按 job 作用域关闭
  await tracker.runScenario('stage_partial_recovery_cannot_mask_dataset_alert', async () => {
    const alert = makeAlert({
      alert_type: 'data_quality', scope_type: 'job', scope_key: 'cn_stock_eod_sync',
    });
    const res = await verifyAlertScope(alert, async () => ({
      rows: [{ status: 'succeeded' }, { status: 'succeeded' }, { status: 'succeeded' }],
    }));
    assert.strictEqual(res.recovered, false, '数据质量告警不能被单次或三次 job 成功掩盖');
    assert.strictEqual(res.reason, 'data_bound_alert_requires_dataset_evidence');
  });

  // 7. 失败后重新发布有效数据（published_at 晚于故障 last_seen_at）：正常关闭对应告警
  await tracker.runScenario('republish_valid_dataset_closes_alert', async () => {
    const alert = makeAlert({
      alert_type: 'data_quality', scope_type: 'dataset', scope_key: 'repo_daily_rates:CN:2026-12-28',
      last_seen_at: '2026-12-28T10:00:00.000Z',
    });
    const res = await verifyAlertScope(alert, async () => ({
      rows: [{
        status: 'published',
        is_stale: false,
        published_at: '2026-12-28T11:30:00.000Z',
        diagnostics: { quality_status: 'passed', query_status: 'verified' },
      }],
    }));
    assert.strictEqual(res.recovered, true, '有效重新发布且发布时间晚于告警应关闭告警');
  });

  // 8. 已恢复后再次失败：新告警时间晚于原成功时间必须保持开启
  await tracker.runScenario('recovered_then_failed_again_stays_open', async () => {
    const firstAlert = makeAlert({ last_seen_at: '2026-12-28T08:00:00.000Z' });
    const recovered = await verifyAlertScope(firstAlert, async (sql) => {
      if (sql.includes('contract')) {
        return { rows: [{ api_name: 'cn/company/fundamental', contract_ok: true, checked_at: '2026-12-28T09:00:00.000Z' }] };
      }
      return { rows: [{ api_name: 'cn/company/fundamental', state: 'closed', last_success_at: '2026-12-28T09:00:00.000Z' }] };
    });
    assert.strictEqual(recovered.recovered, true);

    const reopenedAlert = makeAlert({ last_seen_at: '2026-12-28T10:00:00.000Z' });
    const reopened = await verifyAlertScope(reopenedAlert, async (sql) => {
      if (sql.includes('contract')) {
        return { rows: [{ api_name: 'cn/company/fundamental', contract_ok: true, checked_at: '2026-12-28T09:00:00.000Z' }] };
      }
      return { rows: [{ api_name: 'cn/company/fundamental', state: 'closed', last_success_at: '2026-12-28T09:00:00.000Z' }] };
    });
    assert.strictEqual(reopened.recovered, false, '重开后的告警绝不能被之前的恢复记录再次关掉');
  });

  // 9. 未知/人工/通知型告警策略矩阵：默认禁止自动关闭
  await tracker.runScenario('alert_disposition_policy_matrix_fail_closed', async () => {
    assert.strictEqual(classifyAlertDisposition({ alert_type: 'recovery' }).disposition, 'not_a_fault');
    assert.strictEqual(classifyAlertDisposition({ alert_type: 'unknown_custom_alert' }).disposition, 'manual_disposition');
    assert.strictEqual(classifyAlertDisposition({ alert_type: 'worker_offline' }).disposition, 'manual_disposition');
    assert.strictEqual(classifyAlertDisposition({ alert_type: 'failure' }, { recovered: true }).disposition, 'true_recovery');
    assert.strictEqual(classifyAlertDisposition({ alert_type: 'failure' }, { reason: 'waiting_evidence_not_due' }).disposition, 'normal_waiting');
    for (const [type, policy] of Object.entries(ALERT_EVIDENCE_POLICIES)) {
      const meta = alertEvidencePolicy(type);
      assert.strictEqual(meta.autoResolve, policy.autoResolve !== false, `${type} autoResolve 一致`);
      assert.strictEqual(meta.verifier, policy.verifier, `${type} verifier 一致`);
    }
  });

  // 10. source_endpoint 作用域隔离：通配符结果不能混入具体接口，缺 scope 回退逻辑一致
  await tracker.runScenario('source_endpoint_exact_scope_and_parse_fallback', async () => {
    const alert = makeAlert({ scope_type: 'source_endpoint', scope_key: 'tushare:daily_basic' });
    const res = await verifyAlertScope(alert, async (sql) => {
      if (sql.includes('contract')) {
        return { rows: [{ api_name: 'other_api', contract_ok: true, checked_at: '2026-12-28T12:00:00.000Z' }] };
      }
      return { rows: [{ api_name: 'other_api', state: 'closed', last_success_at: '2026-12-28T12:00:00.000Z' }] };
    });
    assert.strictEqual(res.recovered, false, '其他接口的成功不得关闭 daily_basic 的告警');
    assert.deepStrictEqual(parseAlertScope({ slot_id: 42 }), { type: 'slot', key: '42' });
    assert.deepStrictEqual(parseAlertScope({ job_code: 'hk_rate' }), { type: 'job', key: 'hk_rate' });
  });

  tracker.finish();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

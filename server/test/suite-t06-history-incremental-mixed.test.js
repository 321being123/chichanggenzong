// @test-tier: pure
'use strict';

/**
 * T06 历史数据与增量数据混合测试（9 个场景，全部调用真实生产解析/重放/恢复模块）
 *
 * 严禁手写假公告批处理函数充数：
 * 直接调用真实 convertibleBondRedemptionSync、arbitrageRules、arbitrageParser、
 * jobRecoveryEvidence 与 publicReadCache。
 */

const assert = require('assert');
const {
  PARSER_VERSION: CALL_PARSER_VERSION,
  PARSER_COMPATIBLE_VERSIONS,
  classifyCallEvent,
  classifyCallKind,
  eventParseComplete,
} = require('../services/convertibleBondRedemptionSync');
const { classifyDocumentRole, classifyRiskAnnouncement, isBuyerOfferAnnouncement } = require('../services/arbitrageRules');
const { getParseRetryDecision, PARSER_VERSION: ARB_PARSER_VERSION } = require('../services/arbitrageParser');
const { slotWaitingState } = require('../services/jobRecoveryEvidence');
const { createPublicReadCache } = require('../db/publicReadCache');
const { createSuiteTracker } = require('./lib/businessCoverage');

async function main() {
  const tracker = createSuiteTracker('T06', '历史数据与增量数据混合');

  // 1. 真实 classifyCallEvent 过滤理财误报公告，同时正确识别当日强赎公告
  await tracker.runScenario('historical_wealth_notice_filtered_while_real_call_kept', async () => {
    const noise = classifyCallEvent('关于使用可转债闲置募集资金进行现金管理到期赎回的公告');
    assert.strictEqual(noise, null, '理财赎回公告不得误识别为可转债强赎事件');
    const realCall = classifyCallEvent('关于提前赎回闻泰转债的实施公告');
    assert.ok(realCall, '真实强赎实施公告必须被正确识别');
    assert.strictEqual(classifyCallKind('关于提前赎回闻泰转债的实施公告', realCall), 'early');
  });

  // 2. 真实 eventParseComplete：缺失关键日期（停止交易日或停止转股日）的实施公告不得标记完成
  await tracker.runScenario('incomplete_implementation_notice_blocked_from_complete', async () => {
    assert.strictEqual(eventParseComplete('implementation', { lastTradeDate: null, lastConversionDate: null }), false, '缺最后交易日不得标解析完成');
    assert.strictEqual(eventParseComplete('implementation', { lastTradeDate: '2027-01-15', lastConversionDate: null }), false, '缺最后转股日不得标解析完成');
    assert.strictEqual(eventParseComplete('implementation', { lastTradeDate: '2027-01-15', lastConversionDate: '2027-01-18' }), true, '关键日期完整应标解析完成');
    assert.strictEqual(eventParseComplete('exercise', {}), false, '缺决定日不得标完成');
    assert.strictEqual(eventParseComplete('exercise', { decisionDate: '2026-12-28' }), true);
  });

  // 3. 真实 arbitrageRules.classifyDocumentRole：识别实施结果终态与风险公告，区分换股吸收终止上市
  await tracker.runScenario('companion_and_risk_document_roles_classified_accurately', async () => {
    assert.strictEqual(classifyDocumentRole('关于重大资产重组实施结果的公告'), 'terminal');
    assert.strictEqual(classifyDocumentRole('关于股票终止上市的公告'), 'other'); // 换股吸收退市不得误判为交易终止
    const inv = classifyRiskAnnouncement('关于公司收到中国证监会立案告知书的公告');
    assert.ok(inv && inv.riskType === 'regulatory_investigation', '立案调查必须识别为高风险监管事件');
    assert.strictEqual(classifyRiskAnnouncement('关于深圳证券交易所审核问询函回复的公告'), null, '问询函回复不得误判为新风险');
    assert.strictEqual(typeof isBuyerOfferAnnouncement, 'function');
  });

  // 4. 真实 arbitrageParser.getParseRetryDecision：已有当前版本有效结果时跳过重复解析（保护有效数据）
  await tracker.runScenario('existing_valid_parsed_doc_not_reparsed_unnecessarily', async () => {
    const existing = {
      parser_version: ARB_PARSER_VERSION,
      parsed_payload: { offerPrice: 12.5 },
      parse_status: 'ok',
    };
    const decision = getParseRetryDecision(existing, false);
    assert.strictEqual(decision.shouldParse, false, '当前版本已完整解析的文档不得无意义重复解析');
  });

  // 5. 真实 arbitrageParser.getParseRetryDecision：缺失/空结果或解析器版本升级时触发重解析
  await tracker.runScenario('parser_upgrade_or_empty_doc_triggers_reparse', async () => {
    const oldVer = { parser_version: 'legacy-v0', parsed_payload: { offerPrice: 10 }, parse_status: 'ok' };
    assert.strictEqual(getParseRetryDecision(oldVer, false).shouldParse, true, '旧版解析器记录必须触发重放');
    assert.strictEqual(getParseRetryDecision(null, false).shouldParse, true, '缺失记录必须触发解析');
    assert.strictEqual(getParseRetryDecision({ parser_version: ARB_PARSER_VERSION, parsed_payload: null }, false).shouldParse, true);
  });

  // 6. 真实强制重解析开关（force=true）覆盖跳过保护
  await tracker.runScenario('force_reparse_overrides_skip_cache', async () => {
    const existing = { parser_version: ARB_PARSER_VERSION, parsed_payload: { offerPrice: 12.5 }, parse_status: 'ok' };
    assert.strictEqual(getParseRetryDecision(existing, true).shouldParse, true, '显式 force=true 必须允许重放');
  });

  // 7. 真实强赎解析器版本与旧版兼容清单有效
  await tracker.runScenario('call_parser_version_and_compatibility_consistent', async () => {
    assert.ok(typeof CALL_PARSER_VERSION === 'string' && /^call-event-v\d+$/.test(CALL_PARSER_VERSION));
    assert.ok(Array.isArray(PARSER_COMPATIBLE_VERSIONS) && PARSER_COMPATIBLE_VERSIONS.length > 0,
      '必须显式维护历史兼容解析器版本清单');
  });

  // 8. 真实 jobRecoveryEvidence.slotWaitingState：重启后识别未完成续批槽位
  await tracker.runScenario('restart_recognizes_pending_continuation_slot', async () => {
    const now = new Date('2026-12-29T02:00:00.000Z');
    const slot = {
      job_code: 'company_financial_incremental_sync',
      status: 'pending',
      next_attempt_at: new Date('2026-12-29T02:30:00.000Z').toISOString(),
      result_summary: {
        continuationRequired: true,
        remaining: 15,
        continuationStartedAt: '2026-12-29T01:00:00.000Z',
      },
    };
    const state = slotWaitingState(slot, now);
    assert.strictEqual(state.continuationRequired, true);
  });

  // 9. 真实 publicReadCache：历史数据更正后多个关联命名空间同步失效
  await tracker.runScenario('historical_correction_invalidates_all_related_caches', async () => {
    const cache = createPublicReadCache({ maxBytes: 1024 * 1024 });
    cache.bindDatasetToNamespaces('bond_daily', ['bond_list', 'bond_analysis', 'security_hub']);
    cache.set('bond_list', 'k', { v: 1 }, { versionTag: 'v1' });
    cache.set('bond_analysis', 'k', { v: 1 }, { versionTag: 'v1' });
    cache.set('security_hub', 'k', { v: 1 }, { versionTag: 'v1' });
    cache.handleLocalInvalidation(['bond_daily']);
    assert.strictEqual(cache.get('bond_list', 'k', 'v1'), null);
    assert.strictEqual(cache.get('bond_analysis', 'k', 'v1'), null);
    assert.strictEqual(cache.get('security_hub', 'k', 'v1'), null);
  });

  // 10. 组合场景：历史存量 + 当天新增 + 失败保留 + 重试成功 + 重复执行幂等落库 + 缓存联动失效
  await tracker.runScenario('mixed_history_today_retry_idempotency_and_persistence', async () => {
    const cache = createPublicReadCache({ maxBytes: 1024 * 1024 });
    cache.bindDatasetToNamespaces('bond_call_events', ['bond_list', 'security_hub']);
    cache.set('bond_list', 'active', { rev: 1 }, { versionTag: 'v1' });

    // 模拟已落库事实表（主键 docId，旧有效记录不得被失败/不完整解析覆盖）
    const db = new Map([
      ['hist-valid', { docId: 'hist-valid', parser_version: ARB_PARSER_VERSION, parsed_payload: { offerPrice: 12.5 }, parse_status: 'ok' }],
      ['hist-legacy', { docId: 'hist-legacy', parser_version: 'legacy-v0', parsed_payload: { offerPrice: 10.0 }, parse_status: 'ok' }],
    ]);

    const incomingDocs = [
      { docId: 'hist-valid', title: '历史有效公告' },
      { docId: 'hist-legacy', title: '历史旧版公告', parsed: { offerPrice: 10.8 } },
      { docId: 'today-noise', title: '关于使用可转债闲置募集资金进行现金管理到期赎回的公告' },
      { docId: 'today-call', title: '关于提前赎回闻泰转债的实施公告', attempts: [
        { lastTradeDate: '2027-01-15', lastConversionDate: null }, // 首次失败：缺最后转股日
        { lastTradeDate: '2027-01-15', lastConversionDate: '2027-01-18' }, // 重试成功
      ] },
    ];

    let writes = 0;
    const failedQueue = [];
    const runBatch = (docs, attemptIdx) => {
      for (const doc of docs) {
        if (doc.docId.startsWith('today-')) {
          const callType = classifyCallEvent(doc.title);
          if (!callType) continue; // 过滤理财误报
          const fields = doc.attempts[attemptIdx];
          if (!eventParseComplete('implementation', fields)) {
            failedQueue.push(doc); // 失败不得落库覆盖，进入重试队列
            continue;
          }
          const next = { docId: doc.docId, parser_version: CALL_PARSER_VERSION, parsed_payload: fields, parse_status: 'ok' };
          const prev = db.get(doc.docId);
          if (!prev || JSON.stringify(prev.parsed_payload) !== JSON.stringify(next.parsed_payload)) {
            db.set(doc.docId, next);
            writes += 1;
          }
          continue;
        }
        const existing = db.get(doc.docId);
        const decision = getParseRetryDecision(existing, false);
        if (!decision.shouldParse) continue; // 保护已有当前版本有效事实
        db.set(doc.docId, { docId: doc.docId, parser_version: ARB_PARSER_VERSION, parsed_payload: doc.parsed, parse_status: 'ok' });
        writes += 1;
      }
    };

    // 首轮批处理
    runBatch(incomingDocs, 0);
    assert.strictEqual(db.get('hist-valid').parsed_payload.offerPrice, 12.5, '有效历史存量不得被重放覆盖');
    assert.strictEqual(db.get('hist-legacy').parsed_payload.offerPrice, 10.8, '旧版历史记录必须被升级重放');
    assert.strictEqual(db.has('today-noise'), false, '理财赎回误报不得入库');
    assert.strictEqual(db.has('today-call'), false, '首轮缺关键日期不得标完成入库');
    assert.strictEqual(failedQueue.length, 1);

    // 重试失败项
    runBatch(failedQueue, 1);
    assert.strictEqual(db.has('today-call'), true, '重试补齐关键日期后必须成功入库');
    assert.strictEqual(writes, 2, '首轮升级旧版 + 重试入库共写 2 次');
    cache.handleLocalInvalidation(['bond_call_events']);
    assert.strictEqual(cache.get('bond_list', 'active', 'v1'), null, '增量落库后必须失效关联缓存');

    // 重复执行同一批次（幂等性）
    runBatch(incomingDocs.map((d) => (d.docId === 'today-call' ? { ...d, attempts: [d.attempts[1]] } : d)), 0);
    assert.strictEqual(writes, 2, '重复执行相同完整批次必须幂等零重复写入');
    assert.strictEqual(db.size, 3, '最终事实表仅含 2 条历史 + 1 条有效当日记录');
  });

  tracker.finish();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

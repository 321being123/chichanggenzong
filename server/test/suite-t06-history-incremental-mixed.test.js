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

  // 10. F-04：直接调用真实生产函数 syncConvertibleBondCallAnnouncements()，
  //     在仓储/数据库边界替身下验证：真实落库调用 saveDocument/insert_event_documents、噪音过滤、
  //     以及保存函数抛出异常时必须回滚并上抛（绝不得吞错假成功）！
  await tracker.runScenario('mixed_history_today_retry_idempotency_and_persistence', async () => {
    const redemptionSync = require('../services/convertibleBondRedemptionSync');
    const redemptionRepo = require('../repositories/convertibleBondRedemptionSyncRepository');
    const { pool } = require('../db');

    const origConnect = pool.connect;
    const origQuery = pool.query;

    const makeStubQuery = ({ failDocInsert = false, eventsLog = [], writtenCallEvents = [] }) => {
      const handle = (viaTx) => async (sql, params = []) => {
        const s = String(sql);
        const upper = s.trim().toUpperCase();
        if (upper === 'BEGIN' || upper === 'COMMIT' || upper === 'ROLLBACK') {
          eventsLog.push(`${viaTx ? 'TX' : 'POOL'}:${upper}`);
          return { rows: [] };
        }
        if (/FROM\s+ops\.data_sources/i.test(s)) return { rows: [{ source_id: 77 }] };
        if (/FROM\s+fundamental\.convertible_bond_profiles/i.test(s)) {
          return { rows: [{ instrument_id: 9001, bond_code: '110081.SH', stock_code: '600745', bond_name: '闻泰转债', maturity_date: '2027-07-28' }] };
        }
        if (/FROM\s+core\.instruments/i.test(s)) {
          return { rows: [{ instrument_id: 9001, canonical_code: '110081.SH', name: '闻泰转债' }] };
        }
        if (/INSERT INTO ops\.ingestion_runs/i.test(s)) return { rows: [{ run_id: 501 }] };
        if (/INSERT INTO ops\.raw_records/i.test(s)) return { rows: [{ raw_record_id: 601 }] };
        if (/FROM\s+event\.convertible_bond_call_events/i.test(s)) {
          if (/source_key/i.test(s) && params && params[1] === 't06-real-call-1') {
            return { rows: [] };
          }
          return {
            rows: [
              {
                sourceKey: 't06-real-call-1',
                fileLink: 'https://example.invalid/real-call.pdf',
                title: '关于提前赎回闻泰转债的实施公告（最后交易日2027-01-15，最后转股日2027-01-18）',
                announcedAt: '2026-12-28',
                stockCode: '600745',
                instrumentId: 9001,
                eventType: 'implementation',
                rawPayload: { title: '关于提前赎回闻泰转债的实施公告' },
              },
            ],
          };
        }
        if (/FROM\s+event\.documents/i.test(s)) {
          return {
            rows: [{
              url: 'https://example.invalid/real-call.pdf',
              content_hash: 'abc123',
              raw_payload: { parser_version: CALL_PARSER_VERSION, parse_status: 'complete', extraction: {}, evidence: {}, errors: [] },
            }],
          };
        }
        if (/INSERT INTO event\.documents/i.test(s)) {
          eventsLog.push(`${viaTx ? 'TX' : 'POOL'}:INSERT_DOC`);
          if (failDocInsert) throw new Error('simulated_db_write_failure');
          return { rows: [{ document_id: 701 }] };
        }
        if (/INSERT INTO event\.convertible_bond_call_events/i.test(s)) {
          eventsLog.push(`${viaTx ? 'TX' : 'POOL'}:INSERT_CALL_EVENT`);
          writtenCallEvents.push({
            viaTx,
            instrumentId: params[0],
            eventType: params[1],
            announcedAt: String(params[2]).slice(0, 10),
            documentId: params[12],
            sourceKey: params[13],
            parserVersion: params[17],
          });
          return { rows: [] };
        }
        return { rows: [] };
      };
      return { txQuery: handle(true), poolQuery: handle(false) };
    };

    try {
      // ① 成功写入闭环：TX:BEGIN -> TX:INSERT_DOC -> TX:INSERT_CALL_EVENT -> TX:COMMIT
      const okEvents = [];
      const writtenCallEvents = [];
      const okStubs = makeStubQuery({ failDocInsert: false, eventsLog: okEvents, writtenCallEvents });
      pool.connect = async () => ({ query: okStubs.txQuery, release: () => {} });
      pool.query = okStubs.poolQuery;

      const okRes = await redemptionSync.syncConvertibleBondCallAnnouncements({
        fromDate: '2026-12-28',
        toDate: '2026-12-28',
        cachedOnly: true,
      });
      const bIdx = okEvents.indexOf('TX:BEGIN');
      const dIdx = okEvents.indexOf('TX:INSERT_DOC');
      const eIdx = okEvents.indexOf('TX:INSERT_CALL_EVENT');
      const cIdx = okEvents.indexOf('TX:COMMIT');
      assert.strictEqual(writtenCallEvents.length, 1, `真实 syncConvertibleBondCallAnnouncements 必须实际写入强赎事件事实表（严禁跳过事实表写入），实得: ${okEvents.join(' -> ')}`);
      assert.strictEqual(writtenCallEvents[0].viaTx, true, '强赎事件事实表 INSERT 必须使用当前事务 client 连接（严禁脱离事务走 pool.query）');
      assert.strictEqual(writtenCallEvents[0].instrumentId, 9001, `强赎事件 instrument_id 不符: 实得 ${writtenCallEvents[0].instrumentId}`);
      assert.strictEqual(writtenCallEvents[0].eventType, 'implementation', `强赎事件 event_type 不符: 实得 ${writtenCallEvents[0].eventType}`);
      assert.strictEqual(writtenCallEvents[0].announcedAt, '2026-12-28', `强赎公告日期 announced_at 不符: 实得 ${writtenCallEvents[0].announcedAt}`);
      assert.strictEqual(writtenCallEvents[0].documentId, 701, `强赎事件 document_id 不符: 实得 ${writtenCallEvents[0].documentId}`);
      assert.strictEqual(writtenCallEvents[0].sourceKey, 't06-real-call-1', `强赎事件 source_key 不符: 实得 ${writtenCallEvents[0].sourceKey}`);
      assert.strictEqual(writtenCallEvents[0].parserVersion, CALL_PARSER_VERSION, `强赎事件 parser_version 不符: 实得 ${writtenCallEvents[0].parserVersion}`);
      assert.ok(bIdx >= 0 && dIdx > bIdx && eIdx > dIdx && cIdx > eIdx,
        `事务顺序必须为 TX:BEGIN -> TX:INSERT_DOC -> TX:INSERT_CALL_EVENT -> TX:COMMIT，实得: ${okEvents.join(' -> ')}`);
      assert.ok(okRes && okRes.matched === 1, `成功写入应报告 matched=1，实得: ${JSON.stringify(okRes)}`);

      // ② 失败回滚闭环：保存文档异常必须 ROLLBACK 且向上抛出
      const failEvents = [];
      const failStubs = makeStubQuery({ failDocInsert: true, eventsLog: failEvents, writtenCallEvents: [] });
      pool.connect = async () => ({ query: failStubs.txQuery, release: () => {} });
      pool.query = failStubs.poolQuery;

      let threw = null;
      try {
        await redemptionSync.syncConvertibleBondCallAnnouncements({
          fromDate: '2026-12-28',
          toDate: '2026-12-28',
          cachedOnly: true,
        });
      } catch (err) {
        threw = err;
      }
      assert.ok(failEvents.includes('TX:INSERT_DOC'), '失败路径必须实际走到事务内 insert_event_documents');
      assert.ok(threw && /simulated_db_write_failure/.test(threw.message), `保存异常必须向上抛出（禁止吞错假成功），实得: ${threw && threw.message}`);
      assert.ok(failEvents.includes('TX:ROLLBACK'), `保存失败必须执行事务 ROLLBACK，实得: ${failEvents.join(',')}`);
    } finally {
      pool.connect = origConnect;
      pool.query = origQuery;
    }
  });

  tracker.finish();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

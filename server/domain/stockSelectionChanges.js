// 选股批次结果变化纯领域计算（Item 23）
// 纯函数：0 SQL、0 网络、0 DOM；输出以十进制字符串 instrumentId 为键的双向差集与排名变化。
'use strict';

const crypto = require('crypto');

function stableSortedStringify(value) {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return '[' + value.map(stableSortedStringify).join(',') + ']';
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return '{' + keys.map(k => JSON.stringify(k) + ':' + stableSortedStringify(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function normalizeExclusionSignature(inputManifest) {
  const ex = (inputManifest && inputManifest.exclusion) || {};
  const uniq = arr => Array.from(new Set((Array.isArray(arr) ? arr : []).map(v => String(v || '').trim().toUpperCase()).filter(Boolean))).sort();
  return {
    excludedCodes: uniq(ex.excludedCodes || ex.codes),
    excludedInstrumentIds: uniq(ex.excludedInstrumentIds || ex.instrumentIds),
    excludedIndustries: uniq(ex.excludedIndustries || ex.industries),
    excludeSt: Boolean(ex.excludeSt),
  };
}

/**
 * 冻结影响选股席位的全部条件并生成稳定摘要（排除业务日、分页与纯展示排序）。
 */
function buildConditionFingerprint(run) {
  const manifest = (run && run.input_manifest) || {};
  const normalized = {
    market: String((run && run.market) || '').toUpperCase(),
    strategyId: run && run.strategy_id != null ? String(run.strategy_id) : null,
    strategyCode: String((run && run.strategy_code) || manifest.strategyCode || '').toLowerCase() || null,
    strategyVersion: String((run && run.strategy_version) || ''),
    periodType: String((run && run.period_type) || 'quarter').toLowerCase(),
    runKind: run && run.run_kind === 'personal' ? 'personal' : 'official',
    isShadow: Boolean(run && run.is_shadow),
    valuationMethod: String((run && run.valuation_method) || ''),
    exclusion: normalizeExclusionSignature(manifest),
  };
  const digest = crypto
    .createHash('sha256')
    .update(stableSortedStringify(normalized))
    .digest('hex')
    .slice(0, 24);
  return { fingerprint: digest, conditions: normalized };
}

function memberRankOf(member, index) {
  if (member && Number.isFinite(Number(member.slot_no))) return Number(member.slot_no);
  if (member && Number.isFinite(Number(member.selection_order))) return Number(member.selection_order);
  if (member && Number.isFinite(Number(member.rank))) return Number(member.rank);
  return index + 1;
}

function extractFrozenReason(candidate, member) {
  const src = candidate || member || null;
  if (!src) return { available: false, text: '档案未保存该项' };
  const reasons = Array.isArray(src.exclusion_reasons) && src.exclusion_reasons.length
    ? src.exclusion_reasons
    : (Array.isArray(src.rank_block_reasons) && src.rank_block_reasons.length ? src.rank_block_reasons : null);
  if (reasons) return { available: true, text: reasons.join('；'), codes: reasons };
  if (src.valuation_pass_reason) return { available: true, text: String(src.valuation_pass_reason), codes: [String(src.valuation_pass_reason)] };
  if (src.filter_status) return { available: true, text: `规则状态：${src.filter_status}`, codes: [String(src.filter_status)] };
  return { available: false, text: '档案未保存该项' };
}

/**
 * 比较两期选股组合（以 instrumentId 为键做双向差集与排名变化）。
 */
function compareSelectionRuns({
  currentRun,
  baseRun,
  currentMembers = [],
  baseMembers = [],
  currentCandidatesByInstrument = new Map(),
  baseCandidatesByInstrument = new Map(),
} = {}) {
  const currentFp = buildConditionFingerprint(currentRun);
  const currentMeta = {
    runId: String(currentRun.run_id),
    asOfDate: currentRun.as_of_date_text || currentRun.as_of_date || null,
    periodType: currentRun.period_type || null,
    periodKey: currentRun.period_key || null,
    revision: Number(currentRun.revision || 1),
    conditionFingerprint: currentFp.fingerprint,
  };

  if (!baseRun) {
    return {
      comparable: false,
      reasonCode: 'NO_BASE_RUN',
      reason: '首次运行，尚无可比历史批次',
      basis: 'published_members',
      currentRunId: currentMeta.runId,
      baseRunId: null,
      current: currentMeta,
      base: null,
      entered: [],
      exited: [],
      moved: [],
      unchangedCount: 0,
    };
  }

  const baseFp = buildConditionFingerprint(baseRun);
  const baseMeta = {
    runId: String(baseRun.run_id),
    asOfDate: baseRun.as_of_date_text || baseRun.as_of_date || null,
    periodType: baseRun.period_type || null,
    periodKey: baseRun.period_key || null,
    revision: Number(baseRun.revision || 1),
    conditionFingerprint: baseFp.fingerprint,
  };

  if (currentFp.conditions.market !== baseFp.conditions.market) {
    return {
      comparable: false,
      reasonCode: 'MARKET_MISMATCH',
      reason: '两期所属市场不同，不能直接比较',
      basis: 'published_members',
      currentRunId: currentMeta.runId,
      baseRunId: baseMeta.runId,
      current: currentMeta,
      base: baseMeta,
      entered: [],
      exited: [],
      moved: [],
      unchangedCount: 0,
    };
  }
  if (currentFp.conditions.strategyVersion !== baseFp.conditions.strategyVersion
    || (currentFp.conditions.strategyId && baseFp.conditions.strategyId && currentFp.conditions.strategyId !== baseFp.conditions.strategyId)) {
    return {
      comparable: false,
      reasonCode: 'STRATEGY_MISMATCH',
      reason: '两期策略版本不同，不能直接比较',
      basis: 'published_members',
      currentRunId: currentMeta.runId,
      baseRunId: baseMeta.runId,
      current: currentMeta,
      base: baseMeta,
      entered: [],
      exited: [],
      moved: [],
      unchangedCount: 0,
    };
  }
  if (currentFp.conditions.periodType !== baseFp.conditions.periodType) {
    return {
      comparable: false,
      reasonCode: 'PERIOD_TYPE_MISMATCH',
      reason: '两期周期类型不同，不能直接比较',
      basis: 'published_members',
      currentRunId: currentMeta.runId,
      baseRunId: baseMeta.runId,
      current: currentMeta,
      base: baseMeta,
      entered: [],
      exited: [],
      moved: [],
      unchangedCount: 0,
    };
  }
  if (currentFp.fingerprint !== baseFp.fingerprint) {
    return {
      comparable: false,
      reasonCode: 'CONDITIONS_CHANGED',
      reason: '排除规则或选股口径发生变化，两期不可直接比较',
      basis: 'published_members',
      currentRunId: currentMeta.runId,
      baseRunId: baseMeta.runId,
      current: currentMeta,
      base: baseMeta,
      entered: [],
      exited: [],
      moved: [],
      unchangedCount: 0,
    };
  }

  const sameDate = Boolean(currentMeta.asOfDate && baseMeta.asOfDate && currentMeta.asOfDate === baseMeta.asOfDate);
  const samePeriod = Boolean(currentMeta.periodKey && baseMeta.periodKey && currentMeta.periodKey === baseMeta.periodKey);
  const comparisonKind = (sameDate || samePeriod) ? 'same_period_revision' : 'cross_period';

  const curMap = new Map();
  (currentMembers || []).forEach((m, idx) => {
    const id = String(m.instrument_id != null ? m.instrument_id : m.instrumentId);
    curMap.set(id, { ...m, instrumentId: id, rank: memberRankOf(m, idx) });
  });
  const baseMap = new Map();
  (baseMembers || []).forEach((m, idx) => {
    const id = String(m.instrument_id != null ? m.instrument_id : m.instrumentId);
    baseMap.set(id, { ...m, instrumentId: id, rank: memberRankOf(m, idx) });
  });

  const entered = [];
  const exited = [];
  const moved = [];
  let unchangedCount = 0;

  for (const [id, cur] of curMap.entries()) {
    const prev = baseMap.get(id);
    if (!prev) {
      const reason = extractFrozenReason(currentCandidatesByInstrument.get(id), cur);
      entered.push({
        instrumentId: id,
        code: cur.code || null,
        name: cur.name || null,
        industryName: cur.industry_name || cur.industryName || null,
        rank: cur.rank,
        reasonAvailable: reason.available,
        reasonText: reason.text,
      });
    } else if (cur.rank !== prev.rank) {
      moved.push({
        instrumentId: id,
        code: cur.code || prev.code || null,
        name: cur.name || prev.name || null,
        industryName: cur.industry_name || prev.industry_name || null,
        previousRank: prev.rank,
        rank: cur.rank,
        rankDelta: prev.rank - cur.rank, // 正值表示排名上升
      });
    } else {
      unchangedCount += 1;
    }
  }

  for (const [id, prev] of baseMap.entries()) {
    if (!curMap.has(id)) {
      const reason = extractFrozenReason(currentCandidatesByInstrument.get(id) || baseCandidatesByInstrument.get(id), prev);
      exited.push({
        instrumentId: id,
        code: prev.code || null,
        name: prev.name || null,
        industryName: prev.industry_name || prev.industryName || null,
        previousRank: prev.rank,
        reasonAvailable: reason.available,
        reasonText: reason.text,
      });
    }
  }

  entered.sort((a, b) => a.rank - b.rank || a.instrumentId.localeCompare(b.instrumentId));
  exited.sort((a, b) => a.previousRank - b.previousRank || a.instrumentId.localeCompare(b.instrumentId));
  moved.sort((a, b) => a.rank - b.rank || a.instrumentId.localeCompare(b.instrumentId));

  return {
    comparable: true,
    comparisonKind,
    comparisonLabel: comparisonKind === 'same_period_revision' ? '本期修订' : '跨期变化',
    basis: currentRun.run_kind === 'personal' ? 'personal_members' : 'published_members',
    currentRunId: currentMeta.runId,
    baseRunId: baseMeta.runId,
    current: currentMeta,
    base: baseMeta,
    currentCount: curMap.size,
    baseCount: baseMap.size,
    entered,
    exited,
    moved,
    unchangedCount,
    hasChanges: entered.length > 0 || exited.length > 0 || moved.length > 0,
  };
}

module.exports = {
  buildConditionFingerprint,
  compareSelectionRuns,
  stableSortedStringify,
};

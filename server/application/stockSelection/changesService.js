// 选股历史批次变化比较服务（Item 23）
// 只读快照：在同一只读事务中读取当前批次、基准批次与完整成员及冻结规则证据，绝不触发实时重算。
'use strict';

const { withReadOnlySnapshot } = require('../../db/transaction');
const repository = require('../../repositories/stockSelectionRepository');
const backtestRepo = require('../../repositories/stockSelection/backtestRepository');
const { compareSelectionRuns } = require('../../domain/stockSelectionChanges');

function assertRunOwnerAccess(run, { username, subjectId }) {
  if (!run) {
    const err = new Error('批次不存在');
    err.status = 404;
    throw err;
  }
  if (run.run_kind !== 'personal') return run;
  const ownerSubject = run.owner_subject_id ? String(run.owner_subject_id) : '';
  const owned = ownerSubject
    ? (Boolean(subjectId) && ownerSubject === String(subjectId))
    : (run.owner_username === username);
  if (!owned) {
    const err = new Error('批次不存在');
    err.status = 404;
    throw err;
  }
  return run;
}

async function getRunChanges({ currentRunId, baseRunId = null, username, subjectId = null }) {
  const curId = Number(currentRunId);
  if (!Number.isInteger(curId) || curId <= 0) {
    const err = new Error('currentRunId 参数无效');
    err.status = 400;
    throw err;
  }
  let explicitBaseId = null;
  if (baseRunId !== null && baseRunId !== undefined && baseRunId !== '') {
    explicitBaseId = Number(baseRunId);
    if (!Number.isInteger(explicitBaseId) || explicitBaseId <= 0) {
      const err = new Error('baseRunId 参数无效');
      err.status = 400;
      throw err;
    }
  }

  const runInSnapshot = async tx => {
    const currentRun = assertRunOwnerAccess(
      await repository.findRun(curId, tx),
      { username, subjectId }
    );

    let baseRun = null;
    if (explicitBaseId !== null) {
      baseRun = assertRunOwnerAccess(
        await repository.findRun(explicitBaseId, tx),
        { username, subjectId }
      );
    } else if (currentRun.run_kind === 'personal') {
      baseRun = await backtestRepo.previousPersonalRun({
        market: currentRun.market,
        sourceRunId: currentRun.supersedes_run_id || null,
        excludeRunId: currentRun.run_id,
        ownerUsername: username,
        ownerSubjectId: subjectId,
      }, tx);
    } else {
      baseRun = await backtestRepo.findPreviousComparablePublishedRun({
        market: currentRun.market,
        strategyId: currentRun.strategy_id,
        periodType: currentRun.period_type || 'quarter',
        asOfDate: currentRun.as_of_date_text || currentRun.as_of_date,
        excludeRunId: currentRun.run_id,
        isShadow: currentRun.is_shadow === true,
      }, tx);
    }

    const currentMembers = await repository.listMembers(currentRun.run_id, tx);
    const baseMembers = baseRun ? await repository.listMembers(baseRun.run_id, tx) : [];

    // 尽量附带冻结候选依据（轻量档案若无被淘汰股明细，由 compareSelectionRuns 显式标“档案未保存该项”）
    const currentCandidatesByInstrument = new Map();
    const baseCandidatesByInstrument = new Map();
    const curCandRes = await repository.listCandidates({ runId: currentRun.run_id, limit: 500, offset: 0 }, tx);
    for (const row of (curCandRes.rows || [])) {
      currentCandidatesByInstrument.set(String(row.instrument_id), row);
    }
    if (baseRun) {
      const baseCandRes = await repository.listCandidates({ runId: baseRun.run_id, limit: 500, offset: 0 }, tx);
      for (const row of (baseCandRes.rows || [])) {
        baseCandidatesByInstrument.set(String(row.instrument_id), row);
      }
    }

    return compareSelectionRuns({
      currentRun,
      baseRun,
      currentMembers,
      baseMembers,
      currentCandidatesByInstrument,
      baseCandidatesByInstrument,
    });
  };

  if (typeof withReadOnlySnapshot === 'function') {
    return withReadOnlySnapshot(runInSnapshot);
  }
  return runInSnapshot(null);
}

module.exports = {
  getRunChanges,
};

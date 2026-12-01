#!/usr/bin/env node
'use strict';

// 模拟股市真实选股候选预热——纯只读预演 CLI（零写库、零外部调用）。
// 实际补数与每行业预热统一经后台 A10 人工任务 `classroom_window_backfill`
// （POST /api/admin/jobs/classroom-window-backfill，权限 jobs.backfill）受控排队执行，
// 本脚本不提供写库旁路。
//
// 用法：
//   node server/scripts/prewarmClassroomCandidates.js [--start-year=2011] [--rounds=15] [--per-industry=6] [--industry=银行,食品饮料] [--limit-codes=60] [--json]

const path = require('path');
try { require('dotenv').config({ path: path.join(__dirname, '../../.env') }); } catch (_) { /* ignore */ }

const { pool } = require('../db/connection');
const { planClassroomPrewarm } = require('../services/classroomPrecheckService');

function parseArgs(argv) {
  const out = {
    startYear: 2011,
    totalRounds: 15,
    perIndustryTarget: 6,
    targetIndustryCodes: [],
    limitCodes: null,
    json: false,
    forbiddenWriteFlag: null,
  };
  for (const arg of argv) {
    if (arg === '--apply' || arg === '--execute' || arg === '--write') {
      out.forbiddenWriteFlag = arg;
    } else if (arg === '--json') {
      out.json = true;
    } else if (arg.startsWith('--start-year=')) {
      out.startYear = Number.parseInt(arg.slice('--start-year='.length), 10);
    } else if (arg.startsWith('--rounds=')) {
      out.totalRounds = Number.parseInt(arg.slice('--rounds='.length), 10);
    } else if (arg.startsWith('--per-industry=')) {
      out.perIndustryTarget = Number.parseInt(arg.slice('--per-industry='.length), 10);
    } else if (arg.startsWith('--industry=')) {
      out.targetIndustryCodes = arg.slice('--industry='.length).split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg.startsWith('--limit-codes=')) {
      out.limitCodes = Number.parseInt(arg.slice('--limit-codes='.length), 10);
    }
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.forbiddenWriteFlag) {
    console.error(`[prewarmClassroomCandidates] 本 CLI 仅支持只读预演，禁止 ${args.forbiddenWriteFlag} 直接写库。请通过后台 A10 运维入口 POST /api/admin/jobs/classroom-window-backfill（jobs.backfill）排队执行。`);
    process.exitCode = 2;
    return;
  }

  const plan = await planClassroomPrewarm({
    startYear: args.startYear,
    totalRounds: args.totalRounds,
    perIndustryTarget: args.perIndustryTarget,
    targetIndustryCodes: args.targetIndustryCodes,
    limitCodes: args.limitCodes,
  });

  if (args.json) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  console.log(`=== 模拟股市候选预热只读预演（${plan.startYear}–${plan.endYear}，零写库、零外采） ===`);
  console.log(`统一回溯起点：${plan.lookbackStartDate}（前置 250 日历完整：${plan.hasFullLookbackCalendar ? '是' : '否，A10 补数将自动补齐前置 SSE 日历'}）`);
  console.log(`目标：每行业 ${plan.perIndustryTarget} 只干净股 ｜ 行业总数：${plan.totalIndustries} ｜ 已就绪：${plan.readyIndustriesCount} ｜ 待补齐：${plan.pendingBackfillIndustriesCount}`);
  console.log(
    `拟补齐首选股：${plan.totalPlannedCodes} 只 ｜ 含备选最坏尝试上限：${plan.maxAttemptableCodes} 只（备选 ${plan.totalBackupCodes} 只，前置资料查询 ${plan.profilePrefetchCodes} 只 / ${plan.estimatedProfileCalls} 批）`
  );
  console.log(
    `预计理杏仁调用上限 ≤ ${plan.estimatedLixingerCalls} 次（全命中首选约 ${plan.estimatedLixingerCallsPreferred} 次） ｜ 预计 Tushare 调用上限 ≤ ${plan.estimatedTushareCalls} 次（全命中首选约 ${plan.estimatedTushareCallsPreferred} 次）\n`
  );

  for (const ind of plan.industries) {
    const picks = ind.plannedCandidates
      .map((c) => `${c.canonicalCode}(${c.stockName || ''})`)
      .join(', ');
    console.log(
      `- [${ind.status}] ${ind.industryName}（干净 ${ind.cleanCount} / 可用 ${ind.qualifiedCount} / 候选 ${ind.coarseCount}，需补 ${ind.needCount}）` +
      (picks ? ` → ${picks}` : '')
    );
  }
  console.log('\n提示：确认清单后，请由具备 jobs.backfill 权限的运维账号在后台 A10 触发 POST /api/admin/jobs/classroom-window-backfill 执行。');
}

if (require.main === module) {
  main()
    .catch((err) => {
      console.error('[prewarmClassroomCandidates] 预演失败:', err && err.stack ? err.stack : err);
      process.exitCode = 1;
    })
    .finally(async () => {
      try { await pool.end(); } catch (_) { /* ignore */ }
    });
}

module.exports = { parseArgs, main };

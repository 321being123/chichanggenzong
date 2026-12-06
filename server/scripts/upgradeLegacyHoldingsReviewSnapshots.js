#!/usr/bin/env node
// ========== 持仓分析旧版 v1 匿名快照受控升级脚本（#214，2026-12-06） ==========
// 用法：
//   默认 dry-run（只读比对 holdingsVersion，不写库）：
//     node server/scripts/upgradeLegacyHoldingsReviewSnapshots.js [--request-id 1]
//   显式落库（严格校验 holdingsVersion 一致才升级，不含成本与浮盈亏，同事务写审计事件）：
//     node server/scripts/upgradeLegacyHoldingsReviewSnapshots.js --apply [--request-id 1] [--operator daicunzai]
'use strict';

const path = require('path');
const fs = require('fs');

function loadEnv() {
  const candidates = [
    process.env.HOLDINGS_REVIEW_ENV_FILE,
    '/opt/portfolio/.env',
    path.join(__dirname, '..', '..', '.env'),
  ].filter(Boolean);
  const found = candidates.find(p => fs.existsSync(p));
  if (found) require('dotenv').config({ path: found, override: false });
}
loadEnv();

const { pool } = require('../db/connection');
const holdingsReviewService = require('../services/holdingsReviewService');

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) { out[key] = next; i++; }
    else out[key] = true;
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv);
  const apply = args.apply === true;
  const requestId = args['request-id'] != null ? String(args['request-id']) : null;
  const actorUsername = String(args.operator || process.env.SUDO_USER || process.env.USER || 'system').slice(0, 64);
  const summary = await holdingsReviewService.upgradeLegacyRequestSnapshots({
    apply,
    requestId,
    actorUsername,
  });
  process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
}

main()
  .then(() => pool.end())
  .catch(async (err) => {
    console.error('[upgradeLegacyHoldingsReviewSnapshots] 失败:', err && err.message ? err.message : err);
    await pool.end().catch(() => {});
    process.exit(1);
  });

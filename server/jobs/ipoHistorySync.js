const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { pool, tryClaimJob, releaseJob, startJobRun, finishJobRun } = require('../db');
const { getProviderRuntime, notifyTushareFailover } = require('../services/externalApiConfig');
const repository = require('../repositories/ipoHistorySyncRepository.js');
const { readIndustryClassification } = require('../dataAccess/marketDatasets');
const { upsertIndustryPath } = require('../repositories/industryRepository');
const { withTransaction } = require('../db/transaction');
const { normalizeBusinessDate, todayInZone } = require('../../public/shared/core-date.js');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(PROJECT_ROOT, 'ipo-report', 'ipo_history_sync.py');
const JOB = 'ipo_history_sync';
const IPO_HISTORY_SCHEDULES = [
  { hour: 16, minute: 30, mode: 'prediction_ready' },
  { hour: 18, minute: 0, mode: 'core' },
  { hour: 19, minute: 30, mode: 'core' },
  { hour: 19, minute: 35, mode: 'enrichment' },
];

function shanghaiParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', weekday: 'short'
  }).formatToParts(date);
  return Object.fromEntries(parts.map(part => [part.type, part.value]));
}

function nextIpoHistorySyncDelay(now = new Date()) {
  const p = shanghaiParts(now);
  const current = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  let next = null;
  for (let offset = 0; offset < 8; offset++) {
    const day = new Date(Date.UTC(+p.year, +p.month - 1, +p.day + offset));
    if (day.getUTCDay() === 0 || day.getUTCDay() === 6) continue;
    for (const schedule of IPO_HISTORY_SCHEDULES) {
      const target = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), schedule.hour, schedule.minute, 0);
      if (target > current && (!next || target < next.target)) next = { target, ...schedule };
    }
    if (next) break;
  }
  return next ? next.target - current : 24 * 60 * 60 * 1000;
}

function nextIpoHistorySchedule(now = new Date()) {
  const p = shanghaiParts(now);
  const current = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  let next = null;
  for (let offset = 0; offset < 8; offset++) {
    const day = new Date(Date.UTC(+p.year, +p.month - 1, +p.day + offset));
    if (day.getUTCDay() === 0 || day.getUTCDay() === 6) continue;
    for (const schedule of IPO_HISTORY_SCHEDULES) {
      const target = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), schedule.hour, schedule.minute, 0);
      if (target > current && (!next || target < next.target)) next = { target, ...schedule };
    }
    if (next) break;
  }
  return next
    ? { delay: next.target - current, mode: next.mode, hour: next.hour, minute: next.minute }
    : { delay: 24 * 60 * 60 * 1000, mode: 'core', hour: 18, minute: 0 };
}

function scheduleMarkerFromReason(reason) {
  const match = String(reason || '').match(/(?:^|-)\s*(\d{1,2}:\d{2})(?:$|\D)/);
  return match ? match[1].padStart(5, '0') : '';
}

async function scheduleMarkerFromSlot(slotId) {
  if (!slotId) return '';
  try {
    const { rows } = await repository.select_ops_job_schedule_slots([slotId]);
    if (!rows[0] || !rows[0].scheduled_for) return '';
    const p = shanghaiParts(new Date(rows[0].scheduled_for));
    return `${p.hour}:${p.minute}`;
  } catch (_) {
    return '';
  }
}

function pythonCandidates() {
  const configured = process.env.IPO_PYTHON_PATH;
  const projectVenv = process.platform === 'win32'
    ? path.join(PROJECT_ROOT, 'venv', 'Scripts', 'python.exe')
    : path.join(PROJECT_ROOT, 'venv', 'bin', 'python');
  const legacyVenv = process.platform === 'win32'
    ? path.join(PROJECT_ROOT, 'ipo-report', 'venv', 'Scripts', 'python.exe')
    : path.join(PROJECT_ROOT, 'ipo-report', 'venv', 'bin', 'python');
  const bundled = path.join(process.env.USERPROFILE || '', '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'python', 'python.exe');
  return [configured, fs.existsSync(projectVenv) ? projectVenv : null,
    fs.existsSync(legacyVenv) ? legacyVenv : null, fs.existsSync(bundled) ? bundled : null,
    process.platform === 'win32' ? 'py' : 'python3', 'python'].filter(Boolean);
}

function parseTushareFailovers(value) {
  return String(value || '').split(/\r?\n/).map(line => {
    const match = line.match(/^\[tushare-failover\]\s*(\{.*\})$/);
    if (!match) return null;
    try { return JSON.parse(match[1]); } catch (_) { return null; }
  }).filter(item => item && item.api_name);
}

async function notifyTushareFailovers(failovers = []) {
  for (const item of failovers) {
    await notifyTushareFailover(
      item.api_name, item.from_role || 'primary', item.to_role || 'backup', item.reason, item.recover_at
    ).catch(() => {});
  }
}

function reviewedChainCorrection(correction, targetCodes, targetFields) {
  if (!correction || correction.type !== 'ipo_chain_evidence') return '';
  if (targetFields.length !== 1 || targetFields[0] !== 'business_exposure'
      || !Array.isArray(correction.chainEvidenceRecords) || !correction.chainEvidenceRecords.length) {
    throw new Error('产业链原文证据修正只能用于指定代码的business_exposure阶段');
  }
  const seen = new Set();
  for (const record of correction.chainEvidenceRecords) {
    if (!record || !/^\d{6}$/.test(record.code || '') || !targetCodes.includes(record.code) || seen.has(record.code)
        || !/^[a-f0-9]{64}$/.test(record.content_hash || '') || !/^https:\/\//.test(record.url || '')) {
      throw new Error('产业链证据必须绑定唯一目标代码和已登记原文');
    }
    seen.add(record.code);
  }
  return JSON.stringify(correction.chainEvidenceRecords);
}

function runWith(executable, runtime, businessDate, mode, externalCallCount = 0, targetCodes = [], targetFields = [], correction = null) {
  return new Promise((resolve, reject) => {
    const scriptArgs = [SCRIPT, '--mode', mode || 'core'];
    if (businessDate) scriptArgs.push('--today', String(businessDate).slice(0, 10));
    if (Array.isArray(targetCodes) && targetCodes.length) {
      scriptArgs.push('--target-codes', targetCodes.join(','), '--apply-targeted', '--confirm-production');
    }
    if (Array.isArray(targetFields) && targetFields.length) {
      scriptArgs.push('--target-fields', targetFields.join(','));
    }
    const args = path.basename(executable).toLowerCase() === 'py' ? ['-3', ...scriptArgs] : scriptArgs;
    const child = spawn(executable, args, {
      cwd: PROJECT_ROOT,
      env: {
        ...process.env,
        TUSHARE_TOKEN: runtime.primary || '',
        TUSHARE_BACKUP_TOKEN: runtime.backup || '',
        TUSHARE_TOKEN_MODE: runtime.mode || 'auto',
        IPO_CHAIN_EVIDENCE_CORRECTION: reviewedChainCorrection(correction, targetCodes, targetFields),
        EXTERNAL_CALL_GUARD: '1',
        JOB_EXTERNAL_CALL_USED: String(Math.max(Number(externalCallCount) || 0, 0)),
      },
      windowsHide: true
    });
    let output = '', error = '';
    child.stdout.on('data', chunk => { output += chunk.toString(); });
    child.stderr.on('data', chunk => { error += chunk.toString(); });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) {
        const message = (error || output || `exit ${code}`).trim();
        const failure = new Error(message);
        const jsonLine = error.split(/\r?\n/).map(line => line.trim()).filter(Boolean).reverse().find(line => line.startsWith('{'));
        let structured = null;
        try { structured = jsonLine ? JSON.parse(jsonLine) : null; } catch (_) {}
        if (structured && structured.error) {
          failure.message = structured.error;
          failure.code = structured.errorCode || undefined;
          failure.errorType = structured.errorType || undefined;
          failure.source = structured.source || undefined;
          failure.dataset = structured.dataset || undefined;
          failure.apiName = structured.apiName || undefined;
          failure.recoverAt = structured.recoverAt || undefined;
          failure.tokenFingerprint = structured.tokenFingerprint || undefined;
          failure.credentialProfile = structured.credentialProfile || undefined;
          failure.budgetWindow = structured.budgetWindow || undefined;
          failure.externalCallCount = structured.externalCalls;
          failure.externalSources = structured.externalSources;
        }
        const typed = message.match(/\[(BUDGET_WAIT|JOB_BUDGET_EXCEEDED|RATE_LIMIT|QUOTA_EXHAUSTED|CIRCUIT_OPEN|DATASET_LOCKED|UPSTREAM_5XX|AUTH_ERROR|PERMISSION_DENIED)\]\[([^\]]+)\]/);
        if (typed) {
          failure.code = typed[1]; failure.source = typed[2];
          failure.errorType = typed[1] === 'DATASET_LOCKED' ? 'in_progress' : typed[1] === 'UPSTREAM_5XX' ? 'network' : ['AUTH_ERROR', 'PERMISSION_DENIED'].includes(typed[1]) ? 'permission' : typed[1] === 'JOB_BUDGET_EXCEEDED' ? 'non_retryable' : 'rate_limit';
          const apiMatch = message.match(/\[(?:BUDGET_WAIT|JOB_BUDGET_EXCEEDED|RATE_LIMIT|QUOTA_EXHAUSTED|CIRCUIT_OPEN|DATASET_LOCKED|UPSTREAM_5XX|AUTH_ERROR|PERMISSION_DENIED)\]\[[^\]]+\]\[([^\]]+)\]/);
          if (apiMatch) failure.apiName = apiMatch[1];
        }
        return reject(failure);
      }
      const line = output.trim().split(/\r?\n/).filter(Boolean).pop() || '{}';
      try { resolve({ ...JSON.parse(line), failovers: parseTushareFailovers(error) }); }
      catch (_) { reject(new Error(`同步脚本返回了无法识别的结果: ${line.slice(0, 300)}`)); }
    });
  });
}

async function refreshListedIpoIndustries({ businessDate, mode, targetCodes, targetFields }, deps = {}) {
  const today = todayInZone('Asia/Shanghai', deps.now);
  const targetDate = businessDate == null ? today : normalizeBusinessDate(businessDate);
  const taxonomyOnly = targetCodes.length && targetFields.length === 1 && targetFields[0] === 'sw2021';
  if (!['prediction_ready', 'enrichment'].includes(mode) || (targetFields.length && !taxonomyOnly) || targetDate !== today) {
    return [];
  }
  const list = deps.list || repository.listMissingListedIpoIndustries;
  const read = deps.read || readIndustryClassification;
  const persist = deps.persist || (input => withTransaction(tx => upsertIndustryPath(input, tx)));
  const results = [];
  for (const { security_code: code, canonical_code: tsCode, company_id: companyId } of await list(targetDate, targetCodes)) {
    if (!companyId) {
      results.push({ code, status: 'issuer_unresolved' });
      continue;
    }
    try {
      const industry = await read({ tsCode, asOfDate: targetDate, officialOnly: true });
      const nodes = industry?.industry_nodes;
      if (!nodes?.some(node => node.level === 1) || !nodes.some(node => node.level === 2)) {
        results.push({ code, status: 'industry_path_unavailable' });
        continue;
      }
      const saved = await persist({
        companyId, taxonomyCode: 'SW2021', taxonomyName: '申万行业', taxonomyVersion: '2021',
        nodes, sourceCode: industry.sourceCode, announcedAt: targetDate,
      });
      results.push({ code, status: saved ? 'collected' : 'industry_write_unavailable' });
    } catch (error) {
      results.push({ code, status: 'failed', errorCode: error.code || 'INDUSTRY_REFRESH_FAILED' });
    }
  }
  return results;
}

async function runIpoHistorySync(reason = 'scheduled', businessDate, context = {}) {
  const mode = context.mode === 'targeted' ? 'enrichment'
    : ['prediction_ready', 'enrichment'].includes(context.mode) ? context.mode : 'core';
  const targetCodes = Array.isArray(context.targetCodes)
    ? [...new Set(context.targetCodes.map(code => String(code || '').split('.')[0]).filter(Boolean))]
    : [];
  const targetFields = mode === 'enrichment' && targetCodes.length && Array.isArray(context.targetFields)
    ? [...new Set(context.targetFields.map(field => String(field || '').trim()).filter(Boolean))]
    : [];
  const targeted = targetCodes.length > 0;
  const claimed = await tryClaimJob(JOB);
  if (!claimed) return { skipped: true, reason: 'locked' };
  let runId = null;
  let retryOf = null;
  let scheduleMarker = mode === 'enrichment' ? '19:35' : mode === 'prediction_ready' ? '16:30' : '18:00';
  const errors = [];
  try {
    const runtime = await getProviderRuntime('tushare');
    scheduleMarker = scheduleMarkerFromReason(reason)
      || await scheduleMarkerFromSlot(context.slotId)
      || (mode === 'enrichment' ? '19:35' : mode === 'prediction_ready' ? '16:30' : '18:00');
    const priorRuns = await repository.select_job_runs([JOB]);
    const prior = targeted ? null : priorRuns.rows.find(row => {
      if (!['done', 'failed'].includes(row.status)) return false;
      try {
        const detail = JSON.parse(row.detail || '{}');
        return detail.mode === mode && detail.scheduleMarker === scheduleMarker;
      } catch (_) {
        return false;
      }
    });
    if (prior && prior.status === 'done') {
      return { skipped: true, reason: 'already-ran-today' };
    }
    if (prior && prior.status === 'failed') {
      runId = prior.id;
      retryOf = String(prior.detail || '').slice(0, 1000);
      await repository.update_job_runs([runId, JSON.stringify({ reason: 'retry-after-failure', previous: retryOf, mode, scheduleMarker, slotId: context.slotId || null })]);
    } else {
      runId = await startJobRun(JOB);
    }
    const industryRefresh = await refreshListedIpoIndustries({ businessDate, mode, targetCodes, targetFields });
    for (const executable of pythonCandidates()) {
      try {
        const result = normalizeIpoDiagnostics(await runWith(executable, runtime, businessDate, mode, context.externalCallCount, targetCodes, targetFields, context.manualCorrection), businessDate);
        if (industryRefresh.length) result.industryRefresh = industryRefresh;
        await notifyTushareFailovers(result.failovers);
        const detail = JSON.stringify({ reason, mode, scheduleMarker, slotId: context.slotId || null, targetCodes, targetFields, executable, retryOf, ...result });
        await finishJobRun(runId, result.ok !== false, detail);
        console.log(`[ipo-history] ${reason}/${mode} ${result.ok === false ? '未完成' : '完成'}：拉取${result.fetched || 0}，新增${result.inserted || 0}，刷新${result.refreshed || 0}`);
        return result;
      } catch (error) {
        errors.push(`${executable}: ${error.message}`);
        // 只有解释器不存在才尝试下一个候选；业务/API错误不能换解释器重跑，
        // 否则同一失败会重复消耗额度并制造重复告警。
        if (error && error.code !== 'ENOENT') throw error;
      }
    }
    const failure = new Error(errors.length ? errors.join(' | ') : '未找到可用的 Python 解释器');
    const typed = errors.map(item => item.match(/\[(BUDGET_WAIT|JOB_BUDGET_EXCEEDED|RATE_LIMIT|QUOTA_EXHAUSTED|CIRCUIT_OPEN|DATASET_LOCKED|UPSTREAM_5XX|AUTH_ERROR|PERMISSION_DENIED)\]\[([^\]]+)\]/)).find(Boolean);
    if (typed) {
      failure.code = typed[1]; failure.source = typed[2];
      failure.errorType = typed[1] === 'DATASET_LOCKED' ? 'in_progress' : typed[1] === 'UPSTREAM_5XX' ? 'network' : ['AUTH_ERROR', 'PERMISSION_DENIED'].includes(typed[1]) ? 'permission' : typed[1] === 'JOB_BUDGET_EXCEEDED' ? 'non_retryable' : 'rate_limit';
      const apiMatch = errors.join(' ').match(/\[(?:BUDGET_WAIT|JOB_BUDGET_EXCEEDED|RATE_LIMIT|QUOTA_EXHAUSTED|CIRCUIT_OPEN|DATASET_LOCKED|UPSTREAM_5XX|AUTH_ERROR|PERMISSION_DENIED)\]\[[^\]]+\]\[([^\]]+)\]/);
      if (apiMatch) failure.apiName = apiMatch[1];
    }
    throw failure;
  } catch (error) {
    await finishJobRun(runId, false, JSON.stringify({
      reason, mode, scheduleMarker, slotId: context.slotId || null,
      error: error.message.slice(0, 1000),
    }));
    throw error;
  } finally {
    await releaseJob(JOB);
  }
}

function normalizeIpoDiagnostics(result, businessDate) {
  const diagnostic = result?.datasetDiagnostics?.ipo_history;
  // Python 核心快照核验返回 ingestion_run_id；其 target_date 是次日证券集合，非发布日。
  if (diagnostic && diagnostic.ingestion_run_id && diagnostic.quality_status === 'passed') {
    diagnostic.query_status = 'success';
    diagnostic.partition_key = businessDate;
  }
  return result;
}

function previousWeekday(ymd) {
  const day = new Date(`${ymd}T00:00:00Z`);
  do { day.setUTCDate(day.getUTCDate() - 1); } while (day.getUTCDay() === 0 || day.getUTCDay() === 6);
  return day.toISOString().slice(0, 10);
}

async function runIpoHistoryStartupCatchup(now = new Date()) {
  const p = shanghaiParts(now);
  const today = `${p.year}-${p.month}-${p.day}`;
  const expected = +p.hour >= 18 ? today : previousWeekday(today);
  const { rows } = await repository.select_ops_sync_cursors(['global:ipo_history', 'new_share']);
  const last = rows[0] && rows[0].d ? String(rows[0].d).slice(0, 10) : '';
  if (last >= expected) return { skipped: true, reason: 'fresh', last, expected };
  return runIpoHistorySync('startup-catchup', today, { mode: 'core' });
}

function scheduleIpoHistorySync() {
  function scheduleNext() {
    const next = nextIpoHistorySchedule();
    const timer = setTimeout(async () => {
      const marker = `${String(next.hour).padStart(2, '0')}:${String(next.minute).padStart(2, '0')}`;
      try { await runIpoHistorySync(`weekday-${marker}`, undefined, { mode: next.mode }); }
      catch (error) { console.error('[ipo-history] 同步失败:', error.message); }
      scheduleNext();
    }, next.delay);
    if (timer.unref) timer.unref();
  }
  scheduleNext();
  console.log('[ipo-history] 已调度：工作日 16:30 上市前预测缺口检查；18:00 核心事实；19:30 核心复核；19:35 全量资料补全（上海时间）');
}

module.exports = {
  refreshListedIpoIndustries, reviewedChainCorrection, SCRIPT, nextIpoHistorySyncDelay, runIpoHistorySync, normalizeIpoDiagnostics,
  runIpoHistoryStartupCatchup, scheduleIpoHistorySync, pythonCandidates, nextIpoHistorySchedule,
};

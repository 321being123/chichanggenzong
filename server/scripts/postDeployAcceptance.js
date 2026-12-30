#!/usr/bin/env node
'use strict';

/**
 * 部署后自动验收 CLI 入口（严格 fail-closed：必检项缺失证据默认返回退出码 1）
 *
 * 用法：
 *   node server/scripts/postDeployAcceptance.js --list
 *   node server/scripts/postDeployAcceptance.js --checkpoint=immediate --url=https://cunzaitouzi.cn --expected-version=0.9.7.3
 *   node server/scripts/postDeployAcceptance.js --checkpoint=post_2330_nav_reconcile --offline --evidence=evidence.json
 */

const fs = require('fs');
const path = require('path');
const {
  ACCEPTANCE_CHECKPOINTS,
  findMissedExpectedSlots,
  evaluateAcceptanceCheckpoint,
} = require('../services/postDeployAcceptance');

function parseArgs(argv) {
  const opts = {
    checkpoint: 'immediate',
    list: false,
    offline: false,
    allowUnverified: false,
    url: null,
    expectedVersion: null,
    expectedCommit: null,
    expectedDeployId: null,
    expectedBusinessDate: null,
    maxAgeMinutes: null,
    evidence: null,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--list') opts.list = true;
    else if (arg === '--offline') opts.offline = true;
    else if (arg === '--allow-unverified') opts.allowUnverified = true;
    else if (arg === '--json') opts.json = true;
    else if (arg.startsWith('--checkpoint=')) opts.checkpoint = arg.slice('--checkpoint='.length);
    else if (arg.startsWith('--url=')) opts.url = arg.slice('--url='.length).replace(/\/+$/, '');
    else if (arg.startsWith('--expected-version=')) opts.expectedVersion = arg.slice('--expected-version='.length);
    else if (arg.startsWith('--expected-commit=')) {
      const sha = arg.slice('--expected-commit='.length).trim();
      if (!/^[0-9a-f]{7,40}$/i.test(sha)) {
        throw new Error(`--expected-commit 必须为 7～40 位十六进制 SHA，实得: ${sha}`);
      }
      opts.expectedCommit = sha;
    }
    else if (arg.startsWith('--deploy-id=')) opts.expectedDeployId = arg.slice('--deploy-id='.length);
    else if (arg.startsWith('--business-date=')) opts.expectedBusinessDate = arg.slice('--business-date='.length);
    else if (arg.startsWith('--now=')) {
      const rawNow = arg.slice('--now='.length).trim();
      if (!rawNow || Number.isNaN(Date.parse(rawNow))) {
        throw new Error(`--now 必须为合法 ISO 时间戳，实得: ${rawNow}`);
      }
      opts.now = rawNow;
    }
    else if (arg.startsWith('--max-age-minutes=')) {
      const raw = arg.slice('--max-age-minutes='.length).trim();
      const num = Number(raw);
      if (!raw || !Number.isFinite(num) || num <= 0) {
        throw new Error(`--max-age-minutes 必须为正数，实得: ${raw}`);
      }
      opts.maxAgeMinutes = num;
    }
    else if (arg.startsWith('--evidence=')) opts.evidence = arg.slice('--evidence='.length);
    else throw new Error(`未知参数: ${arg}`);
  }
  return opts;
}

function extractLocalStaticAssetUrls(html, baseUrl) {
  const baseOrigin = new URL(baseUrl).origin;
  const found = new Set();
  const patterns = [
    /<script\b[^>]*\bsrc=["']([^"']+)["']/gi,
    /<link\b[^>]*\brel=["'][^"']*stylesheet[^"']*["'][^>]*\bhref=["']([^"']+)["']/gi,
    /<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\brel=["'][^"']*stylesheet[^"']*["']/gi,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(String(html || ''))) !== null) {
      const raw = m[1].trim();
      if (!raw || raw.startsWith('data:') || raw.startsWith('#')) continue;
      try {
        const resolved = new URL(raw, `${baseUrl}/`);
        if (resolved.origin === baseOrigin) {
          found.add(resolved.href);
        }
      } catch (_) {
        // 忽略非法 URL
      }
    }
  }
  return [...found];
}

async function probeImmediate(url, expectedVersion, expectedCommit = null) {
  const evidence = {};
  const healthRes = await fetch(`${url}/health`);
  const healthJson = await healthRes.json().catch(() => ({}));
  evidence.health_ok = { ok: healthRes.ok && healthJson.status === 'ok', detail: `HTTP ${healthRes.status}` };
  evidence.version_match = expectedVersion
    ? { ok: healthJson.version === expectedVersion, detail: `actual=${healthJson.version || 'unknown'} expected=${expectedVersion}` }
    : { ok: Boolean(healthJson.version), detail: `version=${healthJson.version || 'unknown'}` };
  evidence.process_active = { ok: healthRes.ok && Boolean(healthJson.pid), detail: `pid=${healthJson.pid || 'unknown'}` };

  const liveCommit = healthJson.commit || healthJson.gitSha || healthJson.sha || null;
  if (liveCommit) {
    evidence.commit = String(liveCommit);
    if (expectedCommit) {
      const a = String(liveCommit).toLowerCase();
      const b = String(expectedCommit).toLowerCase();
      evidence.commit_match = { ok: a.length >= 7 && (a.startsWith(b) || b.startsWith(a)), detail: `actual=${liveCommit} expected=${expectedCommit}` };
    }
  }

  const homeRes = await fetch(`${url}/`);
  const homeHtml = homeRes.ok ? await homeRes.text().catch(() => '') : '';
  const assetUrls = homeRes.ok ? extractLocalStaticAssetUrls(homeHtml, url) : [];
  if (!homeRes.ok) {
    evidence.static_assets_ok = { ok: false, detail: `GET / -> HTTP ${homeRes.status}` };
  } else if (assetUrls.length === 0) {
    evidence.static_assets_ok = { ok: false, detail: 'GET / 首页未发现任何同源 JS/CSS 资源，拒绝空页面假通过' };
  } else {
    const failedAssets = [];
    for (const assetUrl of assetUrls) {
      const pathname = new URL(assetUrl).pathname;
      try {
        const res = await fetch(assetUrl);
        if (!res.ok) {
          failedAssets.push(`${pathname}:${res.status}`);
          continue;
        }
        const ct = String(res.headers.get('content-type') || '').toLowerCase();
        const isJs = /\.(m?js)(\?|$)/i.test(pathname);
        const isCss = /\.css(\?|$)/i.test(pathname);
        if (isJs && !/(javascript|ecmascript)/.test(ct)) {
          failedAssets.push(`${pathname}:invalid_js_content_type(${ct || 'empty'})`);
          continue;
        }
        if (isCss && !ct.includes('text/css')) {
          failedAssets.push(`${pathname}:invalid_css_content_type(${ct || 'empty'})`);
          continue;
        }
        if (isJs || isCss) {
          const text = await res.text().catch(() => '');
          if (!text.trim()) {
            failedAssets.push(`${pathname}:empty_body`);
            continue;
          }
        }
      } catch (_) {
        failedAssets.push(`${pathname}:ERR`);
      }
    }
    evidence.static_assets_ok = {
      ok: failedAssets.length === 0,
      detail: failedAssets.length === 0
        ? `GET / HTTP ${homeRes.status}; assets=${assetUrls.length}/${assetUrls.length} ok`
        : `静态资源加载失败 (${failedAssets.length}/${assetUrls.length}): ${failedAssets.slice(0, 5).join(', ')}`,
    };
  }

  // 严禁用 /health 的 HTTP 200 冒充缓存连接成功：必须有明确的 redis/cache 字段才判通过
  if (typeof healthJson.redis === 'boolean') {
    evidence.cache_connected = { ok: healthJson.redis, detail: `health.redis=${healthJson.redis}` };
  } else if (healthJson.redis && typeof healthJson.redis.ok === 'boolean') {
    evidence.cache_connected = { ok: healthJson.redis.ok, detail: JSON.stringify(healthJson.redis) };
  } else if (healthJson.cache && typeof healthJson.cache.connected === 'boolean') {
    evidence.cache_connected = { ok: healthJson.cache.connected, detail: JSON.stringify(healthJson.cache) };
  }
  // 无字段时保留 undefined -> unverified -> fail-closed
  return evidence;
}

function checkOutcome(val) {
  if (val === undefined) return 'missing';
  if (val === true || (val && typeof val === 'object' && val.ok === true)) return 'pass';
  return 'fail';
}

/**
 * 合并实时 HTTP 探测与独立文件证据：
 *  - 文件只能补充实时探测缺失的检查项；
 *  - 实时探测明确失败时，严禁被文件覆盖为通过；
 *  - 双方结论矛盾时一律判失败并保留矛盾说明；
 *  - 若传入 expectedVersion 且外部证据声明了不同的 version/expectedVersion，判定版本不符。
 */
function mergeEvidence(httpEvidence = {}, fileEvidence = {}, expectedVersion = null, expectedCommit = null, fromHttpProbe = false) {
  const merged = { ...httpEvidence };
  for (const [key, fileVal] of Object.entries(fileEvidence || {})) {
    if (!Object.prototype.hasOwnProperty.call(httpEvidence, key) || httpEvidence[key] === undefined) {
      merged[key] = fileVal;
      continue;
    }
    const hState = checkOutcome(httpEvidence[key]);
    const fState = checkOutcome(fileVal);
    if (hState === 'missing') {
      merged[key] = fileVal;
    } else if (fState === 'missing') {
      merged[key] = httpEvidence[key];
    } else if (hState === 'fail' && fState === 'pass') {
      merged[key] = { ok: false, detail: `禁止外部证据覆盖实时探测失败（实时=${httpEvidence[key].detail || 'fail'}）` };
    } else if (hState !== fState) {
      merged[key] = { ok: false, detail: `证据冲突：实时探测(${hState})与外部证据(${fState})不一致` };
    } else {
      merged[key] = httpEvidence[key];
    }
  }
  if (expectedVersion && fileEvidence && fileEvidence.version && String(fileEvidence.version) !== String(expectedVersion)) {
    merged.version_match = { ok: false, detail: `外部证据版本 ${fileEvidence.version} 与预期 ${expectedVersion} 不符` };
  }
  if (expectedVersion && fileEvidence && fileEvidence.expectedVersion && String(fileEvidence.expectedVersion) !== String(expectedVersion)) {
    merged.version_match = { ok: false, detail: `外部证据目标版本 ${fileEvidence.expectedVersion} 与预期 ${expectedVersion} 不符` };
  }
  // 当指定了 expectedCommit 且走了实时 HTTP 探针，若 /health 未返回 commit 字段也不允许靠外部文件静默放行
  if (expectedCommit && fromHttpProbe && (!httpEvidence || !httpEvidence.commit)) {
    merged.commit_match = { ok: false, detail: `实时 /health 未返回 commit 字段，无法核验预期提交 ${expectedCommit}` };
  }
  // 禁止外部文件覆盖实时 HTTP 返回的 commit（若两者不一致直接判失败）
  if (httpEvidence && httpEvidence.commit && fileEvidence) {
    const fileCommit = fileEvidence.commit || fileEvidence.gitSha || fileEvidence.sha;
    merged.commit = httpEvidence.commit;
    if (fileCommit && String(fileCommit).toLowerCase() !== String(httpEvidence.commit).toLowerCase()) {
      merged.commit_conflict = { ok: false, detail: `实时提交 ${httpEvidence.commit} 与外部证据提交 ${fileCommit} 不一致` };
    }
  }
  return merged;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.list) {
    console.log(JSON.stringify(ACCEPTANCE_CHECKPOINTS, null, 2));
    return;
  }

  let fileEvidence = {};
  if (opts.evidence) {
    fileEvidence = JSON.parse(fs.readFileSync(path.resolve(opts.evidence), 'utf8').replace(/^\uFEFF/, ''));
  }
  let httpEvidence = {};
  const fromHttpProbe = Boolean(opts.url && !opts.offline && opts.checkpoint === 'immediate');
  if (fromHttpProbe) {
    httpEvidence = await probeImmediate(opts.url, opts.expectedVersion, opts.expectedCommit);
  } else if (opts.url && !opts.offline && opts.checkpoint !== 'immediate' && !opts.evidence) {
    // 其余 7 个时点尚未接入无鉴权 HTTP 探针，严禁假绿
    console.error(`[postDeployAcceptance] 时点 ${opts.checkpoint} 暂未接入远程主动采集，请配合 --evidence=<证据JSON> 运行`);
  }
  const evidence = mergeEvidence(httpEvidence, fileEvidence, opts.expectedVersion, opts.expectedCommit, fromHttpProbe);

  let missedSummary = null;
  if (Array.isArray(evidence.existingSlots) && evidence.businessDate) {
    missedSummary = findMissedExpectedSlots({
      existingSlots: evidence.existingSlots,
      businessDate: evidence.businessDate,
      marketStates: evidence.marketStates,
      previousMarketStates: evidence.previousMarketStates || null,
      now: opts.now || evidence.collectedAt || evidence.now || null,
      requireIntervalContinuity: !opts.allowUnverified && opts.checkpoint === 'pre_close',
    });
    // 从实际槽位检测结果自动推导两项结论，不再要求人工重复填写布尔值；若文件显式填 false 则仍判失败
    const derivedSlotsComplete = {
      ok: missedSummary.missed.length === 0 && missedSummary.timeMismatches.length === 0,
      detail: missedSummary.missed.length === 0 && missedSummary.timeMismatches.length === 0
        ? `基于 ${evidence.existingSlots.length} 条实际槽位核验通过（无漏排/无错时）`
        : `漏排 ${missedSummary.missed.length} 项、错时 ${missedSummary.timeMismatches.length} 项`,
    };
    const derivedNoCollision = {
      ok: missedSummary.modeCollisions.length === 0,
      detail: missedSummary.modeCollisions.length === 0
        ? `基于 ${evidence.existingSlots.length} 条实际槽位核验无模式碰撞`
        : `发现模式碰撞 ${missedSummary.modeCollisions.length} 处`,
    };
    if (evidence.expected_slots_complete === undefined) {
      evidence.expected_slots_complete = derivedSlotsComplete;
    } else if (checkOutcome(evidence.expected_slots_complete) === 'pass' && !derivedSlotsComplete.ok) {
      evidence.expected_slots_complete = { ok: false, detail: `人工声明通过但实际槽位检出异常：${derivedSlotsComplete.detail}` };
    }
    if (evidence.no_mode_collisions === undefined) {
      evidence.no_mode_collisions = derivedNoCollision;
    } else if (checkOutcome(evidence.no_mode_collisions) === 'pass' && !derivedNoCollision.ok) {
      evidence.no_mode_collisions = { ok: false, detail: `人工声明无碰撞但实际槽位检出异常：${derivedNoCollision.detail}` };
    }
  } else if (opts.checkpoint === 'pre_close') {
    // 收盘前检查必须提供真实任务槽位与业务日期，否则禁止跳过漏排检查
    evidence.expected_slots_complete = { ok: false, detail: '缺少 businessDate 或 existingSlots 实际槽位证据，无法核验漏排' };
    evidence.no_mode_collisions = { ok: false, detail: '缺少 businessDate 或 existingSlots 实际槽位证据，无法核验模式碰撞' };
  }

  const evaluation = evaluateAcceptanceCheckpoint(opts.checkpoint, evidence, {
    allowUnverified: opts.allowUnverified,
    requireIdentity: !opts.allowUnverified,
    fromHttpProbe,
    expectedVersion: opts.expectedVersion,
    expectedCommit: opts.expectedCommit,
    expectedDeployId: opts.expectedDeployId,
    expectedBusinessDate: opts.expectedBusinessDate,
    maxAgeMinutes: opts.maxAgeMinutes,
    now: opts.now || undefined,
  });
  const liveCommitFailed = Boolean((evidence.commit_match && evidence.commit_match.ok === false) || (evidence.commit_conflict && evidence.commit_conflict.ok === false));
  const missedFailed = Boolean(missedSummary && !missedSummary.ok);
  const output = {
    ...evaluation,
    ok: evaluation.ok && !missedFailed && !liveCommitFailed,
    complete: evaluation.complete && !missedFailed && !liveCommitFailed,
    missedSummary,
  };
  console.log(JSON.stringify(output, null, 2));
  if (!output.ok) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[postDeployAcceptance] 失败:', err.message);
    process.exit(1);
  });
}

module.exports = { parseArgs, extractLocalStaticAssetUrls, probeImmediate, mergeEvidence };

// ========== 社群会员持仓分析首版核心服务（2026-12-04，方案 §12）==========
// 职责：会员权益期与每期两次额度裁决、申请预览/冻结/幂等提交、自助撤回与补说明、
// 默认处理人配置与改派、工作台领取/草稿并发修订/发布与更正、站内通知同事务写与失效、
// 以及会员核对通过/撤回联动。0 SQL（全部 SQL 位于 holdingsReviewRepository / accessControlRepository / db/notifications）。
const crypto = require('crypto');
const { pool } = require('../db/connection');
const notifStore = require('../db/notifications');
const accessRepo = require('../repositories/accessControlRepository');
const repo = require('../repositories/holdingsReviewRepository');
const txControl = require('../repositories/transactionControl');
const snapshotSvc = require('./holdingsReviewSnapshot');
const financialsSvc = require('./holdingsReviewFinancials');

const CONSENT_VERSION_CURRENT = 'holdings_review_consent_v2';
const DEFAULT_PREFERRED_HANDLER_USERNAME = 'daicunzai';
const QUOTA_PER_PERIOD = 2;
const COMPLIANCE_DISCLAIMER = '分析是群主的个人专业建议，仅用于参考，不构成个性化证券投资建议或买卖承诺。';

function createError(status, message, extra) {
  const err = new Error(message);
  err.status = status;
  if (extra) Object.assign(err, extra);
  return err;
}

function normalizeId(raw, label) {
  const s = String(raw || '').trim();
  if (!/^\d+$/.test(s)) throw createError(400, (label || '编号') + '不合法');
  return s;
}

function cleanText(val, maxLen) {
  return String(val == null ? '' : val).normalize('NFC').trim().slice(0, maxLen || 2000);
}

// ---------- 标准会员年度（上海时间 2 月 1 日 00:00 至次年 2 月 1 日 00:00，结束时刻不含）----------
function standardYearEndIso(coverageYear) {
  return String(coverageYear + 1) + '-02-01T00:00:00+08:00';
}

function deriveCoverageYearAndEnd(batch) {
  const expDateStr = financialsSvc.shanghaiDateOf(batch.membership_expires_at);
  if (!expDateStr) {
    throw createError(400, '会员批次缺少有效的到期时间');
  }
  const ey = parseInt(expDateStr.slice(0, 4), 10);
  const em = parseInt(expDateStr.slice(5, 7), 10);
  const ed = parseInt(expDateStr.slice(8, 10), 10);

  let coverageYear;
  if (batch.coverage_year != null && Number.isFinite(Number(batch.coverage_year))) {
    coverageYear = parseInt(batch.coverage_year, 10);
  } else if (em === 1 || (em === 2 && ed === 1)) {
    coverageYear = ey - 1;
  } else {
    coverageYear = ey;
  }

  let endsAt;
  if ((em === 1 && ed === 31) || (em === 2 && ed === 1)) {
    endsAt = String(ey) + '-02-01T00:00:00+08:00';
  } else {
    // 非标准到期日：结束时刻不含（取次毫秒或到期日之后）
    const ms = new Date(batch.membership_expires_at).getTime();
    endsAt = new Date(ms + 1).toISOString();
  }
  return { coverageYear: coverageYear, endsAt: endsAt };
}

function parseSourceClaimIds(raw) {
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch (_) { return []; }
  }
  return [];
}

// ---------- 会员核对通过 / 撤回联动（同事务由 membershipService 调用）----------
async function syncPeriodOnMembershipApproveInTx(client, params) {
  const p = params || {};
  const subjectId = String(p.subjectId || '');
  const username = String(p.username || '');
  const claimId = String(p.claimId || '');
  const batch = p.batch;
  if (!subjectId || !username || !batch) return null;

  await repo.lockUserBySubjectId(client, subjectId);
  const periods = await repo.lockPeriodsBySubject(client, subjectId);
  const derived = deriveCoverageYearAndEnd(batch);
  const coverageYear = derived.coverageYear;
  const endsAt = derived.endsAt;
  const approvedAt = p.approvedAt ? new Date(p.approvedAt) : new Date();
  const approvedMs = approvedAt.getTime();
  const endsMs = new Date(endsAt).getTime();

  const existing = periods.find(function (row) { return Number(row.coverage_year) === coverageYear; });
  if (existing) {
    const claimIds = parseSourceClaimIds(existing.source_claim_ids);
    if (claimId && claimIds.indexOf(claimId) < 0) claimIds.push(claimId);
    // 复用同一年度额度记录：保留更早的 starts_at（不把已有生效日推迟），不重置已用次数
    const existingStartsMs = new Date(existing.starts_at).getTime();
    const existingEndsMs = new Date(existing.ends_at).getTime();
    const finalStartsAt = existingStartsMs <= approvedMs ? existing.starts_at : approvedAt.toISOString();
    const finalEndsAt = existingEndsMs >= endsMs ? existing.ends_at : endsAt;
    const updated = await repo.upsertPeriod(client, {
      subjectId: subjectId,
      username: username,
      coverageYear: coverageYear,
      startsAt: finalStartsAt,
      endsAt: finalEndsAt,
      status: 'active',
      source: existing.source === 'manual_grant' ? 'manual_grant' : 'membership_claim',
      sourceClaimIds: claimIds,
      evidenceNote: existing.evidence_note || ('会员核对批次：' + (batch.title || batch.id)),
      grantedBy: p.actor || existing.granted_by || '',
    });

    // 若该期曾因撤回误批而暂停了处理中的单据，原期恢复后自动解除暂停
    if (existing.status === 'revoked') {
      const openReqs = await repo.selectOpenRequestsByPeriod(client, existing.id);
      for (let i = 0; i < openReqs.length; i++) {
        if (openReqs[i].paused_by_revocation) {
          await repo.updateRequestState(client, {
            id: openReqs[i].id,
            pausedByRevocation: false,
            pausedReason: '',
          });
          await repo.insertEvent(client, {
            requestId: openReqs[i].id,
            eventType: 'resumed_after_reapproval',
            actorUsername: p.actor || '',
            detail: '原会员权益期重新核对通过，恢复持仓分析处理',
            metadata: { claimId: claimId, coverageYear: coverageYear },
          });
        }
      }
    }
    return updated;
  }

  // 新年度权益期：检查是否存在当前仍有效的更早权益期（提前续费下一期 → 新期从上一有效期结束边界开始）
  const activeEarlier = periods
    .filter(function (row) {
      return row.status === 'active'
        && Number(row.coverage_year) < coverageYear
        && new Date(row.ends_at).getTime() > approvedMs;
    })
    .sort(function (a, b) { return new Date(b.ends_at).getTime() - new Date(a.ends_at).getTime(); });

  let startsAt;
  if (activeEarlier.length) {
    startsAt = new Date(activeEarlier[0].ends_at).toISOString();
  } else {
    startsAt = approvedAt.toISOString();
  }

  if (new Date(endsAt).getTime() <= new Date(startsAt).getTime()) {
    // 边界保护：若批准时间已晚于结束边界，不建立无效空窗口
    return null;
  }

  return repo.upsertPeriod(client, {
    subjectId: subjectId,
    username: username,
    coverageYear: coverageYear,
    startsAt: startsAt,
    endsAt: endsAt,
    status: 'active',
    source: 'membership_claim',
    sourceClaimIds: claimId ? [claimId] : [],
    evidenceNote: '会员核对批次：' + (batch.title || batch.id),
    grantedBy: p.actor || '',
  });
}

async function reconcileOnMembershipRevokeInTx(client, params) {
  const p = params || {};
  const subjectId = String(p.subjectId || '');
  const username = String(p.username || '');
  const revokedClaimId = String(p.revokedClaimId || '');
  if (!subjectId) return { revokedPeriods: 0, closedRequests: 0, pausedRequests: 0 };

  await repo.lockUserBySubjectId(client, subjectId);
  const periods = await repo.lockPeriodsBySubject(client, subjectId);
  const remainingApproved = await repo.selectApprovedClaimsForSubject(subjectId, client);

  const coveredYears = new Set();
  remainingApproved.forEach(function (c) {
    if (String(c.id) === revokedClaimId) return;
    try {
      const d = deriveCoverageYearAndEnd(c);
      coveredYears.add(d.coverageYear);
    } catch (_) { /* ignore */ }
  });

  let revokedPeriods = 0;
  let closedRequests = 0;
  let pausedRequests = 0;

  for (let i = 0; i < periods.length; i++) {
    const period = periods[i];
    if (period.status !== 'active') continue;
    if (period.source !== 'membership_claim') continue; // 手工核对登记不受批次撤回影响
    if (coveredYears.has(Number(period.coverage_year))) continue; // 仍有同年度其他有效核对记录

    // 该期已失去所有有效核对凭据 → 标记为 revoked
    const claimIds = parseSourceClaimIds(period.source_claim_ids).filter(function (id) { return id !== revokedClaimId; });
    await repo.upsertPeriod(client, {
      subjectId: period.subject_id,
      username: period.username || username,
      coverageYear: Number(period.coverage_year),
      startsAt: period.starts_at,
      endsAt: period.ends_at,
      status: 'revoked',
      source: period.source,
      sourceClaimIds: claimIds,
      evidenceNote: period.evidence_note || '',
      grantedBy: p.actor || period.granted_by || '',
    });
    revokedPeriods += 1;

    const openReqs = await repo.selectOpenRequestsByPeriod(client, period.id);
    for (let j = 0; j < openReqs.length; j++) {
      const req = openReqs[j];
      if (req.status === 'submitted') {
        await repo.updateRequestState(client, {
          id: req.id,
          status: 'declined',
          declineReason: '会员核对已撤回，该权益期失效，申请已自动关闭并返还原期次数',
          quotaRefunded: !req.quota_refunded ? true : null,
          quotaRefundReason: !req.quota_refunded ? 'membership_claim_revoked' : null,
        });
        await repo.invalidateWorkbenchNotifications(client, req.id, '会员核对已撤回，待办已自动关闭');
        await repo.insertEvent(client, {
          requestId: req.id,
          eventType: 'closed_by_membership_revoke',
          actorUsername: p.actor || '',
          detail: '撤回会员核对导致权益期失效，同事务关闭待受理申请并返还原期额度',
          metadata: { revokedClaimId: revokedClaimId, periodId: period.id },
        });
        closedRequests += 1;
      } else if (req.status === 'in_review' || req.status === 'needs_info') {
        await repo.updateRequestState(client, {
          id: req.id,
          pausedByRevocation: true,
          pausedReason: '该权益期会员核对已撤回，暂停处理与发布；原期恢复后可继续',
        });
        await repo.invalidateWorkbenchNotifications(client, req.id, '会员核对已撤回，待办已暂停');
        await repo.insertEvent(client, {
          requestId: req.id,
          eventType: 'paused_by_membership_revoke',
          actorUsername: p.actor || '',
          detail: '撤回会员核对导致权益期失效，已受理申请暂停处理与发布（保留草稿与已用次数）',
          metadata: { revokedClaimId: revokedClaimId, periodId: period.id },
        });
        pausedRequests += 1;
      }
    }
  }

  return { revokedPeriods: revokedPeriods, closedRequests: closedRequests, pausedRequests: pausedRequests };
}

// ---------- 默认处理人配置与解析 ----------
function parseDefaultHandlerRaw(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) {
    return null;
  }
}

async function resolveDefaultHandler(executor) {
  const cfgRow = await repo.selectDefaultHandlerConfig(executor);
  const cfg = parseDefaultHandlerRaw(cfgRow && cfgRow.value);

  if (cfg && cfg.subjectId) {
    const user = await repo.selectUserBySubjectId(cfg.subjectId, executor);
    if (user && user.status === 'active') {
      const ok = await repo.userHasEffectivePermission(user.subject_id, 'holdings_review.handle', executor);
      if (ok) {
        return {
          mode: 'configured',
          configVersion: Number(cfg.configVersion || 1),
          handler: user,
          warning: '',
        };
      }
    }
    return {
      mode: 'configured_invalid',
      configVersion: Number(cfg.configVersion || 1),
      handler: null,
      warning: '已配置的默认处理人（' + (cfg.username || cfg.subjectId) + '）已停用或失去 holdings_review.handle 权限，新申请将进入待分派队列',
    };
  }

  // 未显式配置时，优先选用有效且具备 holdings_review.handle 的 daicunzai
  const fallback = await repo.selectUserByUsername(DEFAULT_PREFERRED_HANDLER_USERNAME, executor);
  if (fallback && fallback.status === 'active') {
    const ok = await repo.userHasEffectivePermission(fallback.subject_id, 'holdings_review.handle', executor);
    if (ok) {
      return {
        mode: 'auto_daicunzai',
        configVersion: Number((cfg && cfg.configVersion) || 0),
        handler: fallback,
        warning: '',
      };
    }
  }
  return {
    mode: 'unassigned',
    configVersion: Number((cfg && cfg.configVersion) || 0),
    handler: null,
    warning: '未配置有效默认处理人（默认候选 ' + DEFAULT_PREFERRED_HANDLER_USERNAME + ' 未就绪或未获处理权），新申请将进入待分派队列',
  };
}

async function getDefaultHandlerConfig() {
  const [resolved, eligible] = await Promise.all([
    resolveDefaultHandler(),
    repo.selectEligibleHandlers(),
  ]);
  return {
    mode: resolved.mode,
    configVersion: resolved.configVersion,
    warning: resolved.warning,
    handler: resolved.handler ? {
      subjectId: resolved.handler.subject_id,
      username: resolved.handler.username,
      nickname: resolved.handler.nickname || '',
    } : null,
    eligibleHandlers: eligible.map(function (h) {
      return { subjectId: h.subject_id, username: h.username, nickname: h.nickname || '' };
    }),
  };
}

async function updateDefaultHandlerConfig(params) {
  const p = params || {};
  const targetUsername = cleanText(p.username, 64);
  const expectedVersion = p.expectedVersion == null ? null : parseInt(p.expectedVersion, 10);

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const cfgRow = await repo.selectDefaultHandlerConfig(client);
    const current = parseDefaultHandlerRaw(cfgRow && cfgRow.value);
    const currentVersion = Number((current && current.configVersion) || 0);
    if (expectedVersion !== null && expectedVersion !== currentVersion) {
      throw createError(409, '默认处理人配置已被他人更新，请刷新后重试', { currentVersion: currentVersion });
    }

    let nextPayload;
    let detail;
    if (!targetUsername) {
      nextPayload = {
        subjectId: null,
        username: '',
        configVersion: currentVersion + 1,
        updatedBy: p.actor || '',
        updatedAt: new Date().toISOString(),
      };
      detail = '清空默认处理人配置（恢复按默认策略解析）';
    } else {
      const targetUser = await repo.selectUserByUsername(targetUsername, client);
      if (!targetUser || targetUser.status !== 'active') {
        throw createError(400, '目标处理人账号不存在或已停用');
      }
      const canHandle = await repo.userHasEffectivePermission(targetUser.subject_id, 'holdings_review.handle', client);
      if (!canHandle) {
        throw createError(400, '目标账号未具备 holdings_review.handle 权限，不可设为默认处理人');
      }
      nextPayload = {
        subjectId: targetUser.subject_id,
        username: targetUser.username,
        configVersion: currentVersion + 1,
        updatedBy: p.actor || '',
        updatedAt: new Date().toISOString(),
      };
      detail = '设置持仓分析默认处理人为 ' + targetUser.username;
    }

    await repo.upsertDefaultHandlerConfig(client, JSON.stringify(nextPayload));
    await accessRepo.insertAudit(client, {
      actor: p.actor || '',
      action: 'holdings_review_default_handler_update',
      target: nextPayload.username || '(auto)',
      requestId: p.requestId || '',
      detail: detail,
      metadata: { previous: current || null, next: nextPayload },
    });
    await txControl.commit(client);
    return getDefaultHandlerConfig();
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    throw e;
  } finally {
    client.release();
  }
}

// ---------- 站内通知写入（独立于 FEEDBACK_TODO_NOTIFY_ENABLED，随原事务提交）----------
async function notifyUserInTx(client, opts) {
  const recipient = opts.recipient;
  if (!recipient || !recipient.subject_id || !recipient.username) return null;
  const created = await notifStore.insertNotification(client, {
    type: 'system',
    title: opts.title,
    body: opts.body,
    targetKind: opts.targetKind,
    targetId: String(opts.targetId),
    dedupeKey: opts.dedupeKey,
    payload: opts.payload || {},
  });
  if (!created || !created.id) return null;
  await notifStore.insertRecipient(client, {
    notificationId: created.id,
    recipientSlotKey: opts.slotKey || ('holdings_review:' + recipient.subject_id),
    recipientUsername: recipient.username,
    recipientIdentity: recipient.account_identity || '',
    recipientSubjectId: recipient.subject_id,
    status: 'delivered',
  });
  return created.id;
}

// ---------- 会员侧：权益概览、预览、提交、我的申请与报告 ----------
function classifyMemberPeriods(periods, nowMs) {
  let currentPeriod = null;
  let nextPeriod = null;
  const activePeriods = (periods || []).filter(function (p) { return p.status === 'active'; });
  for (let i = 0; i < activePeriods.length; i++) {
    const row = activePeriods[i];
    const startMs = new Date(row.starts_at).getTime();
    const endMs = new Date(row.ends_at).getTime();
    if (startMs <= nowMs && nowMs < endMs) {
      currentPeriod = row;
    } else if (startMs > nowMs) {
      if (!nextPeriod || startMs < new Date(nextPeriod.starts_at).getTime()) {
        nextPeriod = row;
      }
    }
  }
  return { currentPeriod: currentPeriod, nextPeriod: nextPeriod };
}

function formatPeriodDto(row) {
  if (!row) return null;
  const used = Number(row.used_count || 0);
  const limit = Number(row.quota_limit || QUOTA_PER_PERIOD);
  return {
    id: row.id,
    coverageYear: Number(row.coverage_year),
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    startsDate: financialsSvc.shanghaiDateOf(row.starts_at),
    endsDate: financialsSvc.shanghaiDateOf(new Date(new Date(row.ends_at).getTime() - 1)),
    quotaLimit: limit,
    usedCount: used,
    remainingQuota: Math.max(limit - used, 0),
    status: row.status,
    source: row.source,
    evidenceNote: row.evidence_note || '',
  };
}

async function getMemberOverview(authUser) {
  const subjectId = authUser && authUser.subject_identity;
  const username = authUser && authUser.username;
  if (!subjectId || !username) throw createError(401, '未登录');

  const [paidBindings, periods, requests] = await Promise.all([
    repo.selectActivePaidMemberBindings(subjectId),
    repo.selectPeriodsBySubject(subjectId),
    repo.selectRequestsBySubject(subjectId),
  ]);

  const nowMs = Date.now();
  const isActivePaidMember = paidBindings.length > 0;
  const hasSubmitPerm = Array.isArray(authUser.grantedPermissions)
    && authUser.grantedPermissions.indexOf('holdings_review.submit') >= 0;

  const classified = classifyMemberPeriods(periods, nowMs);
  const currentPeriod = formatPeriodDto(classified.currentPeriod);
  const nextPeriod = formatPeriodDto(classified.nextPeriod);
  const openRequest = requests.find(function (r) {
    return r.status === 'submitted' || r.status === 'in_review' || r.status === 'needs_info';
  }) || null;

  const hasHistory = requests.length > 0;
  const canEnter = isActivePaidMember || hasHistory;
  let canSubmit = false;
  let submitDisabledReason = '';

  if (!isActivePaidMember) {
    submitDisabledReason = '当前账号暂无有效的付费社群会员资格，不可发起新申请（历史已发布报告仍可查阅）';
  } else if (!hasSubmitPerm) {
    submitDisabledReason = '当前会员角色暂未开启持仓分析提交权限';
  } else if (!currentPeriod) {
    submitDisabledReason = nextPeriod
      ? ('已确认下一会员期将于 ' + nextPeriod.startsDate + ' 生效，生效后可使用两次额度')
      : '当前会员资格尚未登记对应年度权益期，请联系管理员核对补录';
  } else if (currentPeriod.remainingQuota <= 0) {
    submitDisabledReason = '当前会员期（' + currentPeriod.coverageYear + '年度）两次额度已用完';
  } else if (openRequest) {
    submitDisabledReason = '您当前已有一笔进行中的持仓分析申请（#' + openRequest.id + '），完成后可再次申请';
  } else {
    canSubmit = true;
  }

  return {
    canEnter: canEnter,
    isActivePaidMember: isActivePaidMember,
    hasSubmitPermission: hasSubmitPerm,
    canSubmit: canSubmit,
    submitDisabledReason: submitDisabledReason,
    consentVersion: CONSENT_VERSION_CURRENT,
    disclaimer: COMPLIANCE_DISCLAIMER,
    currentPeriod: currentPeriod,
    nextPeriod: nextPeriod,
    openRequest: openRequest ? { id: openRequest.id, status: openRequest.status } : null,
    requests: requests,
  };
}

async function previewPortfolio(authUser, params) {
  const subjectId = authUser && authUser.subject_identity;
  const username = authUser && authUser.username;
  if (!subjectId || !username) throw createError(401, '未登录');

  const overview = await getMemberOverview(authUser);
  if (!overview.isActivePaidMember) {
    throw createError(403, '仅有效付费社群会员可发起持仓分析预览');
  }
  if (!overview.hasSubmitPermission) {
    throw createError(403, '无权限：需要 holdings_review.submit 权限', {
      permission: 'holdings_review.submit',
      denied: 'permission',
    });
  }

  const preview = await snapshotSvc.buildPortfolioPreview({
    username: username,
    selectedAccounts: params && params.selectedAccounts,
  });

  return {
    canSubmit: preview.canSubmit && overview.canSubmit,
    blockReason: preview.blockReason || overview.submitDisabledReason || '',
    holdingsVersion: preview.holdingsVersion,
    consentVersion: CONSENT_VERSION_CURRENT,
    disclaimer: COMPLIANCE_DISCLAIMER,
    snapshot: preview.snapshotPayload,
    memberScope: preview.memberScopePayload,
    currentPeriod: overview.currentPeriod,
    nextPeriod: overview.nextPeriod,
  };
}

function sanitizeStockNotes(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  const keys = Object.keys(raw).slice(0, 500);
  for (let i = 0; i < keys.length; i++) {
    const k = cleanText(keys[i], 80);
    if (!k) continue;
    out[k] = cleanText(raw[keys[i]], 500);
  }
  return out;
}

function buildRequestFingerprint(selectedAccounts, holdingsVersion, consentVersion, memberNote, stockNotes) {
  const normalizedNotes = stockNotes
    ? Object.keys(stockNotes).sort().map(function (k) { return [k, stockNotes[k]]; })
    : [];
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({
      accounts: (selectedAccounts || []).slice().sort(),
      holdingsVersion: holdingsVersion || '',
      consentVersion: consentVersion || '',
      memberNote: memberNote || '',
      stockNotes: normalizedNotes,
    }))
    .digest('hex');
}

async function submitRequest(authUser, params) {
  const subjectId = authUser && authUser.subject_identity;
  const username = authUser && authUser.username;
  if (!subjectId || !username) throw createError(401, '未登录');

  const p = params || {};
  const clientRequestId = cleanText(p.clientRequestId, 100);
  if (!clientRequestId) throw createError(400, '缺少提交请求号 clientRequestId');
  const consentVersion = cleanText(p.consentVersion, 64);
  if (!p.consentConfirmed || consentVersion !== CONSENT_VERSION_CURRENT) {
    throw createError(400, '请先阅读并勾选本次持仓分析授权确认');
  }
  const expectedHoldingsVersion = cleanText(p.holdingsVersion, 64);
  if (!expectedHoldingsVersion) {
    throw createError(400, '请先完成持仓预览后再提交');
  }
  const memberNote = cleanText(p.memberNote, 1000);
  const stockNotes = sanitizeStockNotes(p.stockNotes);

  // 先查幂等重试凭证，再算可用额度（方案 §12.4）
  const preExisting = await repo.selectRequestBySubjectAndClientReqId(subjectId, clientRequestId);

  // 重新生成当前实时预览（仅读库），检查账户/持仓/现金基准是否变动
  const preview = await snapshotSvc.buildPortfolioPreview({
    username: username,
    selectedAccounts: p.selectedAccounts,
    stockNotes: stockNotes,
  });
  const fingerprint = buildRequestFingerprint(
    preview.memberScopePayload.selectedAccounts,
    expectedHoldingsVersion,
    consentVersion,
    memberNote,
    stockNotes
  );

  if (preExisting) {
    if (preExisting.request_fingerprint === fingerprint) {
      return { idempotentReplay: true, request: preExisting };
    }
    throw createError(409, '相同的提交请求号对应了不同的申请内容，请刷新页面重新发起');
  }

  if (preview.holdingsVersion !== expectedHoldingsVersion) {
    throw createError(409, '您的账户选择、持仓或现金基准已发生变化，请重新预览确认后再提交', {
      code: 'SNAPSHOT_STALE',
      latestHoldingsVersion: preview.holdingsVersion,
    });
  }
  if (!preview.canSubmit) {
    throw createError(400, preview.blockReason || '当前组合不满足提交条件');
  }

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    // 串行化同一主体的权益期与额度裁决
    const lockedUser = await repo.lockUserBySubjectId(client, subjectId);
    if (!lockedUser || lockedUser.status !== 'active') {
      throw createError(403, '账号状态异常，无法提交');
    }

    // 锁内再次检查幂等
    const existingInLock = await repo.selectRequestBySubjectAndClientReqId(subjectId, clientRequestId, client);
    if (existingInLock) {
      if (existingInLock.request_fingerprint === fingerprint) {
        await txControl.commit(client);
        return { idempotentReplay: true, request: existingInLock };
      }
      throw createError(409, '相同的提交请求号对应了不同的申请内容，请刷新页面重新发起');
    }

    // 锁内复核有效社群会员角色与 holdings_review.submit 权限
    const [paidBindings, hasSubmitPerm] = await Promise.all([
      repo.selectActivePaidMemberBindings(subjectId, client),
      repo.userHasEffectivePermission(subjectId, 'holdings_review.submit', client),
    ]);
    if (!paidBindings.length) {
      throw createError(403, '当前账号暂无有效的付费社群会员资格，无法提交申请');
    }
    if (!hasSubmitPerm) {
      throw createError(403, '无权限：需要 holdings_review.submit 权限', {
        permission: 'holdings_review.submit',
        denied: 'permission',
      });
    }

    const openReq = await repo.selectOpenRequestBySubject(subjectId, client);
    if (openReq) {
      throw createError(409, '您当前已有一笔进行中的持仓分析申请（#' + openReq.id + '），不可重复提交');
    }

    const periods = await repo.lockPeriodsBySubject(client, subjectId);
    const classified = classifyMemberPeriods(periods, Date.now());
    const currentPeriod = classified.currentPeriod;
    if (!currentPeriod) {
      throw createError(403, '当前时间没有有效的持仓分析权益期');
    }
    const usedCount = await repo.countUsedQuotaForPeriod(currentPeriod.id, client);
    if (usedCount >= Number(currentPeriod.quota_limit || QUOTA_PER_PERIOD)) {
      throw createError(409, '当前会员期（' + currentPeriod.coverage_year + '年度）两次额度已用完');
    }

    const defaultHandlerRes = await resolveDefaultHandler(client);
    const assigned = defaultHandlerRes.handler;

    const inserted = await repo.insertRequest(client, {
      subjectId: subjectId,
      username: username,
      periodId: currentPeriod.id,
      coverageYear: Number(currentPeriod.coverage_year),
      clientRequestId: clientRequestId,
      requestFingerprint: fingerprint,
      assignedHandlerSubjectId: assigned ? assigned.subject_id : null,
      assignedHandlerUsername: assigned ? assigned.username : '',
      memberNote: memberNote,
      selectedAccountsCount: preview.snapshotPayload.selectedAccountsCount,
      excludedAccountsCount: preview.snapshotPayload.excludedAccountsCount,
      snapshotVersion: preview.holdingsVersion,
      snapshotAt: preview.snapshotPayload.valuationAt,
      snapshotPayload: preview.snapshotPayload,
      memberScopePayload: preview.memberScopePayload,
      consentVersion: consentVersion,
    });

    await repo.insertEvent(client, {
      requestId: inserted.id,
      eventType: 'submitted',
      actorSubjectId: subjectId,
      actorUsername: username,
      detail: assigned
        ? ('会员提交持仓分析申请，已分派给默认处理人 ' + assigned.username)
        : '会员提交持仓分析申请，进入待分派队列',
      metadata: {
        periodId: currentPeriod.id,
        coverageYear: Number(currentPeriod.coverage_year),
        assignedHandler: assigned ? assigned.username : '',
      },
    });

    if (assigned) {
      await notifyUserInTx(client, {
        recipient: assigned,
        title: '有新的会员持仓分析待办',
        body: '您收到一笔新的社群会员持仓分析申请（#' + inserted.id + '），请前往持仓分析工作台处理。',
        targetKind: 'holdings_review_workbench',
        targetId: inserted.id,
        dedupeKey: 'holdings_review.assigned:' + inserted.id + ':' + assigned.subject_id + ':0',
        slotKey: 'holdings_review_handler:' + assigned.subject_id,
        payload: { requestId: inserted.id, kind: 'holdings_review_submitted' },
      });
    }

    await txControl.commit(client);
    return { idempotentReplay: false, request: inserted };
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    if (e && e.code === '23505') {
      throw createError(409, '您已有进行中的持仓分析申请或重复请求，请刷新查看');
    }
    throw e;
  } finally {
    client.release();
  }
}

// ---------- #214：旧版 v1 匿名快照受控补齐（严格校验 holdingsVersion，不含成本与浮盈亏）----------
function isLegacyV1Snapshot(snap) {
  if (!snap || typeof snap !== 'object') return false;
  if (Number(snap.schemaVersion) >= 2) return false;
  const holdings = Array.isArray(snap.holdings) ? snap.holdings : [];
  if (!holdings.length) return false;
  return holdings.every(function (h) {
    return h && h.price == null && h.quantity == null && h.marketValueCny == null;
  });
}

async function tryBuildUpgradedV2Snapshot(req, executor) {
  if (!req || !isLegacyV1Snapshot(req.snapshot_payload)) {
    return { eligible: false, matched: false, reason: 'not_legacy_v1' };
  }
  const username = String(req.username || '').trim();
  const expectedVersion = String(req.snapshot_version || '').trim();
  if (!username || !expectedVersion) {
    return { eligible: true, matched: false, reason: 'missing_identity_or_version' };
  }
  const scope = req.member_scope_payload && typeof req.member_scope_payload === 'object'
    ? req.member_scope_payload
    : null;
  const selectedAccounts = scope && Array.isArray(scope.selectedAccounts) && scope.selectedAccounts.length
    ? scope.selectedAccounts
    : undefined;
  const preview = await snapshotSvc.buildPortfolioPreview({
    username: username,
    selectedAccounts: selectedAccounts,
  }, executor);
  if (!preview || preview.holdingsVersion !== expectedVersion) {
    return {
      eligible: true,
      matched: false,
      reason: 'holdings_version_mismatch',
      expectedVersion: expectedVersion,
      currentVersion: preview ? preview.holdingsVersion : '',
    };
  }
  const origSnap = req.snapshot_payload || {};
  const upgraded = Object.assign({}, preview.snapshotPayload, {
    schemaVersion: 2,
    valuationAt: origSnap.valuationAt || req.snapshot_at || preview.snapshotPayload.valuationAt,
    upgradedFromV1: true,
  });
  return {
    eligible: true,
    matched: true,
    reason: 'matched',
    snapshotPayload: upgraded,
    holdingsVersion: preview.holdingsVersion,
  };
}

async function enrichLegacySnapshotForRead(req) {
  if (!req || !isLegacyV1Snapshot(req.snapshot_payload)) return req;
  try {
    const res = await tryBuildUpgradedV2Snapshot(req);
    if (res && res.matched && res.snapshotPayload) {
      return Object.assign({}, req, { snapshot_payload: res.snapshotPayload });
    }
  } catch (_) {
    // 只读补齐失败不阻断详情查看，保留原 v1 快照与横幅提示
  }
  return req;
}

async function upgradeLegacyRequestSnapshots(options) {
  const opts = options || {};
  const apply = opts.apply === true;
  const actorUsername = cleanText(opts.actorUsername || 'system', 64) || 'system';
  const requestId = opts.requestId != null && String(opts.requestId).trim() !== ''
    ? normalizeId(opts.requestId, '申请编号')
    : null;

  const candidates = await repo.selectLegacyV1Requests(requestId);
  const results = [];
  for (let i = 0; i < candidates.length; i++) {
    const row = candidates[i];
    if (!apply) {
      let check;
      try {
        check = await tryBuildUpgradedV2Snapshot(row);
      } catch (err) {
        check = { eligible: true, matched: false, reason: 'preview_error:' + (err && err.message ? err.message : String(err)) };
      }
      results.push({
        requestId: row.id,
        username: row.username,
        status: row.status,
        applied: false,
        matched: Boolean(check && check.matched),
        reason: (check && check.reason) || 'unknown',
        holdingsCount: check && check.snapshotPayload ? check.snapshotPayload.holdingsCount : (row.snapshot_payload && row.snapshot_payload.holdings ? row.snapshot_payload.holdings.length : 0),
        totalNetAssetCny: check && check.snapshotPayload ? check.snapshotPayload.totalNetAssetCny : null,
        totalCashCny: check && check.snapshotPayload ? check.snapshotPayload.totalCashCny : null,
      });
      continue;
    }

    const client = await pool.connect();
    try {
      await txControl.begin(client);
      const locked = await repo.lockRequestById(client, row.id);
      if (!locked || !isLegacyV1Snapshot(locked.snapshot_payload)) {
        await txControl.rollback(client);
        results.push({ requestId: row.id, username: row.username, applied: false, matched: false, reason: 'already_upgraded_or_missing' });
        continue;
      }
      const check = await tryBuildUpgradedV2Snapshot(locked, client);
      if (!check.matched || !check.snapshotPayload) {
        await txControl.rollback(client);
        results.push({
          requestId: locked.id,
          username: locked.username,
          applied: false,
          matched: false,
          reason: check.reason || 'holdings_version_mismatch',
          expectedVersion: check.expectedVersion || locked.snapshot_version,
          currentVersion: check.currentVersion || '',
        });
        continue;
      }
      await repo.updateRequestSnapshotPayload(client, {
        id: locked.id,
        snapshotPayload: check.snapshotPayload,
      });
      await repo.insertEvent(client, {
        requestId: locked.id,
        eventType: 'legacy_snapshot_upgraded',
        actorUsername: actorUsername,
        detail: '按精确匹配的 holdingsVersion 从库内补齐旧版 v1 持仓快照的真实账户、现价、数量与市值（不含成本与浮盈亏）',
        metadata: {
          holdingsVersion: check.holdingsVersion,
          holdingsCount: check.snapshotPayload.holdingsCount,
          totalNetAssetCny: check.snapshotPayload.totalNetAssetCny,
          totalCashCny: check.snapshotPayload.totalCashCny,
        },
      });
      await txControl.commit(client);
      results.push({
        requestId: locked.id,
        username: locked.username,
        status: locked.status,
        applied: true,
        matched: true,
        reason: 'upgraded',
        holdingsCount: check.snapshotPayload.holdingsCount,
        totalNetAssetCny: check.snapshotPayload.totalNetAssetCny,
        totalCashCny: check.snapshotPayload.totalCashCny,
      });
    } catch (e) {
      await txControl.rollback(client).catch(function () {});
      throw e;
    } finally {
      client.release();
    }
  }
  return {
    apply: apply,
    scanned: candidates.length,
    upgraded: results.filter(function (r) { return r.applied; }).length,
    matched: results.filter(function (r) { return r.matched; }).length,
    items: results,
  };
}

async function getMemberRequestDetail(authUser, requestIdRaw) {
  const subjectId = authUser && authUser.subject_identity;
  if (!subjectId) throw createError(401, '未登录');
  const requestId = normalizeId(requestIdRaw, '申请编号');

  const rawReq = await repo.selectRequestForMember(requestId, subjectId);
  if (!rawReq) throw createError(404, '未找到对应的持仓分析申请');
  const req = await enrichLegacySnapshotForRead(rawReq);

  const reports = await repo.selectReportsByRequest(requestId);
  const latestReport = reports[0] || null;
  let financialCheck = null;
  if (latestReport) {
    // 首版在打开报告时只读检查站内已落库财报
    financialCheck = await financialsSvc.evaluateHoldingsFinancials({
      holdings: (req.snapshot_payload && req.snapshot_payload.holdings) || [],
      baselines: latestReport.financial_baselines || [],
      publishedAt: latestReport.published_at || req.published_at,
    });
  }

  return {
    request: req,
    reports: reports,
    latestReport: latestReport,
    financialCheck: financialCheck,
    disclaimer: COMPLIANCE_DISCLAIMER,
  };
}

async function withdrawMemberRequest(authUser, requestIdRaw) {
  const subjectId = authUser && authUser.subject_identity;
  const username = authUser && authUser.username;
  if (!subjectId || !username) throw createError(401, '未登录');
  const requestId = normalizeId(requestIdRaw, '申请编号');

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const req = await repo.lockRequestById(client, requestId);
    if (!req || req.subject_id !== subjectId) {
      throw createError(404, '未找到对应的持仓分析申请');
    }
    if (req.status !== 'submitted') {
      throw createError(409, '当前申请已开始处理或已结束，无法自助撤回');
    }

    await repo.updateRequestState(client, {
      id: req.id,
      status: 'withdrawn',
      quotaRefunded: !req.quota_refunded ? true : null,
      quotaRefundReason: !req.quota_refunded ? 'member_withdrawn' : null,
    });
    await repo.invalidateWorkbenchNotifications(client, req.id, '会员已自助撤回该申请');
    await repo.insertEvent(client, {
      requestId: req.id,
      eventType: 'withdrawn',
      actorSubjectId: subjectId,
      actorUsername: username,
      detail: '会员在待受理状态下自助撤回申请，已返还原权益期一次额度',
      metadata: { periodId: req.period_id },
    });

    await txControl.commit(client);
    return { ok: true, requestId: req.id, status: 'withdrawn', quotaRefunded: true };
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    throw e;
  } finally {
    client.release();
  }
}

async function submitMemberSupplement(authUser, requestIdRaw, noteRaw) {
  const subjectId = authUser && authUser.subject_identity;
  const username = authUser && authUser.username;
  if (!subjectId || !username) throw createError(401, '未登录');
  const requestId = normalizeId(requestIdRaw, '申请编号');
  const note = cleanText(noteRaw, 2000);
  if (!note) throw createError(400, '请填写补充说明内容');

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const req = await repo.lockRequestById(client, requestId);
    if (!req || req.subject_id !== subjectId) {
      throw createError(404, '未找到对应的持仓分析申请');
    }
    if (req.paused_by_revocation) {
      throw createError(409, '该申请因会员核对撤回处于暂停状态，暂不可提交补充');
    }
    if (req.status !== 'needs_info') {
      throw createError(409, '仅「待补说明」状态的申请可提交文字补充');
    }

    await repo.updateRequestSupplement(client, {
      id: req.id,
      supplementNote: note,
      actorUsername: username,
    });
    await repo.insertEvent(client, {
      requestId: req.id,
      eventType: 'supplement_submitted',
      actorSubjectId: subjectId,
      actorUsername: username,
      detail: '会员提交文字补充说明，状态恢复为处理中（保留原持仓快照）',
      metadata: { noteLength: note.length },
    });

    if (req.assigned_handler_subject_id) {
      const handler = await repo.selectUserBySubjectId(req.assigned_handler_subject_id, client);
      if (handler && handler.status === 'active') {
        await notifyUserInTx(client, {
          recipient: handler,
          title: '会员已补充持仓分析说明',
          body: '持仓分析申请（#' + req.id + '）已收到会员补充说明，请前往工作台继续处理。',
          targetKind: 'holdings_review_workbench',
          targetId: req.id,
          dedupeKey: 'holdings_review.supplement:' + req.id + ':' + handler.subject_id + ':' + Date.now(),
          slotKey: 'holdings_review_handler:' + handler.subject_id,
          payload: { requestId: req.id, kind: 'holdings_review_supplement' },
        });
      }
    }

    await txControl.commit(client);
    return { ok: true, requestId: req.id, status: 'in_review' };
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    throw e;
  } finally {
    client.release();
  }
}

// ---------- 工作台与处理人动作 ----------
function hasPerm(authUser, perm) {
  return Boolean(authUser && Array.isArray(authUser.grantedPermissions) && authUser.grantedPermissions.indexOf(perm) >= 0);
}

async function listWorkbenchRequests(authUser, filters) {
  const actorSubjectId = authUser && authUser.subject_identity;
  if (!actorSubjectId) throw createError(401, '未登录');
  const canHandle = hasPerm(authUser, 'holdings_review.handle');
  const canAssign = hasPerm(authUser, 'holdings_review.assign');
  if (!canHandle && !canAssign) {
    throw createError(403, '无权限访问持仓分析工作台', { denied: 'permission', permission: 'holdings_review.handle' });
  }

  const f = filters || {};
  let scope = String(f.scope || 'all').trim();
  if (!canAssign) {
    if (scope !== 'mine' && scope !== 'unassigned') scope = 'handleable';
  }

  const [items, pendingCounts, defaultHandler] = await Promise.all([
    repo.selectWorkbenchRequests({
      scope: scope,
      status: f.status || 'all',
      limit: f.limit || 50,
      actorSubjectId: actorSubjectId,
    }),
    repo.countWorkbenchPending(actorSubjectId, canAssign),
    resolveDefaultHandler(),
  ]);

  return {
    items: items,
    pendingCounts: pendingCounts,
    canHandle: canHandle,
    canAssign: canAssign,
    defaultHandlerWarning: defaultHandler.warning || '',
    defaultHandler: defaultHandler.handler ? {
      subjectId: defaultHandler.handler.subject_id,
      username: defaultHandler.handler.username,
      nickname: defaultHandler.handler.nickname || '',
    } : null,
  };
}

async function getWorkbenchRequestDetail(authUser, requestIdRaw) {
  const actorSubjectId = authUser && authUser.subject_identity;
  if (!actorSubjectId) throw createError(401, '未登录');
  if (!hasPerm(authUser, 'holdings_review.handle')) {
    throw createError(403, '无权限：查看持仓快照与草稿需要 holdings_review.handle 权限', {
      denied: 'permission',
      permission: 'holdings_review.handle',
    });
  }
  const requestId = normalizeId(requestIdRaw, '申请编号');
  const rawReq = await repo.selectRequestForWorkbench(requestId);
  if (!rawReq) throw createError(404, '未找到对应的持仓分析申请');

  // 严格范围校验：处理人只能查看分派给自己的快照与草稿；待领单需先经事务领取
  if (!rawReq.assigned_handler_subject_id || rawReq.assigned_handler_subject_id !== actorSubjectId) {
    throw createError(403, rawReq.assigned_handler_subject_id
      ? '该申请当前分派给其他处理人，您无权查看持仓快照与草稿'
      : '该申请尚在待领队列，请先领取后再查看持仓快照与草稿');
  }
  const enrichedReq = await enrichLegacySnapshotForRead(rawReq);
  // 工作台响应保持不暴露 member_scope_payload 内部字段
  const req = Object.assign({}, enrichedReq);
  delete req.member_scope_payload;

  const [reports, events] = await Promise.all([
    repo.selectReportsByRequest(requestId),
    repo.selectEventsByRequest(requestId),
  ]);

  const latestReport = reports[0] || null;
  const compareBaselines = latestReport
    ? (latestReport.financial_baselines || [])
    : (req.draft_financial_baselines || []);
  const financialCheck = await financialsSvc.evaluateHoldingsFinancials({
    holdings: (req.snapshot_payload && req.snapshot_payload.holdings) || [],
    baselines: compareBaselines,
    publishedAt: latestReport ? latestReport.published_at : null,
  });

  return {
    request: req,
    reports: reports,
    events: events,
    financialCheck: financialCheck,
    disclaimer: COMPLIANCE_DISCLAIMER,
  };
}

async function claimRequest(authUser, requestIdRaw) {
  const actorSubjectId = authUser && authUser.subject_identity;
  const actorUsername = authUser && authUser.username;
  if (!actorSubjectId || !actorUsername) throw createError(401, '未登录');
  if (!hasPerm(authUser, 'holdings_review.handle')) {
    throw createError(403, '无权限：需要 holdings_review.handle 权限', {
      denied: 'permission',
      permission: 'holdings_review.handle',
    });
  }
  const requestId = normalizeId(requestIdRaw, '申请编号');

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const req = await repo.lockRequestById(client, requestId);
    if (!req) throw createError(404, '未找到对应的持仓分析申请');
    if (req.paused_by_revocation) {
      throw createError(409, '该申请因会员核对撤回处于暂停状态，暂不可受理');
    }
    if (req.status !== 'submitted') {
      throw createError(409, '当前状态（' + req.status + '）不可受理领取');
    }
    if (req.assigned_handler_subject_id && req.assigned_handler_subject_id !== actorSubjectId) {
      throw createError(409, '该申请已分派给其他处理人，无法直接领取');
    }

    await repo.updateRequestAssignee(client, {
      id: req.id,
      handlerSubjectId: actorSubjectId,
      handlerUsername: actorUsername,
      markClaimed: true,
      status: 'in_review',
    });
    await repo.insertEvent(client, {
      requestId: req.id,
      eventType: 'claimed',
      actorSubjectId: actorSubjectId,
      actorUsername: actorUsername,
      detail: actorUsername + ' 开始受理申请，状态进入处理中',
    });

    await txControl.commit(client);
    return { ok: true, requestId: req.id, status: 'in_review', assignedHandlerUsername: actorUsername };
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    throw e;
  } finally {
    client.release();
  }
}

async function reassignRequest(authUser, requestIdRaw, params) {
  const actorSubjectId = authUser && authUser.subject_identity;
  const actorUsername = authUser && authUser.username;
  if (!actorSubjectId || !actorUsername) throw createError(401, '未登录');
  if (!hasPerm(authUser, 'holdings_review.assign')) {
    throw createError(403, '无权限：需要 holdings_review.assign 权限', {
      denied: 'permission',
      permission: 'holdings_review.assign',
    });
  }
  const requestId = normalizeId(requestIdRaw, '申请编号');
  const p = params || {};
  const targetUsername = cleanText(p.targetUsername, 64);
  const reason = cleanText(p.reason, 200);

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const req = await repo.lockRequestById(client, requestId);
    if (!req) throw createError(404, '未找到对应的持仓分析申请');
    if (req.status === 'withdrawn' || req.status === 'declined') {
      throw createError(409, '已撤回或已关闭的申请不可改派');
    }

    let nextHandler = null;
    if (targetUsername) {
      nextHandler = await repo.selectUserByUsername(targetUsername, client);
      if (!nextHandler || nextHandler.status !== 'active') {
        throw createError(400, '目标处理人账号不存在或已停用');
      }
      const canHandle = await repo.userHasEffectivePermission(nextHandler.subject_id, 'holdings_review.handle', client);
      if (!canHandle) {
        throw createError(400, '目标账号未具备 holdings_review.handle 权限，无法改派');
      }
    }

    const prevHandlerSubjectId = req.assigned_handler_subject_id;
    const prevHandlerUsername = req.assigned_handler_username;

    // 改派后立即收回原处理人旧待办通知的未读状态
    if (prevHandlerSubjectId && (!nextHandler || prevHandlerSubjectId !== nextHandler.subject_id)) {
      await repo.invalidateWorkbenchNotifications(client, req.id, '申请已改派给其他处理人', prevHandlerSubjectId);
    }

    await repo.updateRequestAssignee(client, {
      id: req.id,
      handlerSubjectId: nextHandler ? nextHandler.subject_id : null,
      handlerUsername: nextHandler ? nextHandler.username : '',
      markClaimed: false,
      status: null,
    });

    await repo.insertEvent(client, {
      requestId: req.id,
      eventType: 'reassigned',
      actorSubjectId: actorSubjectId,
      actorUsername: actorUsername,
      detail: nextHandler
        ? ('改派处理人：' + (prevHandlerUsername || '待分派') + ' → ' + nextHandler.username + (reason ? '（' + reason + '）' : ''))
        : ('退回待分派队列（原处理人：' + (prevHandlerUsername || '无') + '）'),
      metadata: {
        previousHandler: prevHandlerUsername || '',
        nextHandler: nextHandler ? nextHandler.username : '',
        reason: reason,
      },
    });

    await accessRepo.insertAudit(client, {
      actor: actorUsername,
      action: 'holdings_review_reassign',
      target: String(req.id),
      requestId: p.requestId || '',
      detail: '改派持仓分析 #' + req.id + ' 至 ' + (nextHandler ? nextHandler.username : '待分派队列'),
      metadata: {
        requestId: req.id,
        previousHandler: prevHandlerUsername || '',
        nextHandler: nextHandler ? nextHandler.username : '',
      },
    });

    if (nextHandler && nextHandler.subject_id !== prevHandlerSubjectId) {
      await notifyUserInTx(client, {
        recipient: nextHandler,
        title: '您收到一条改派的持仓分析待办',
        body: '社群会员持仓分析申请（#' + req.id + '）已改派给您，请前往持仓分析工作台处理。',
        targetKind: 'holdings_review_workbench',
        targetId: req.id,
        dedupeKey: 'holdings_review.assigned:' + req.id + ':' + nextHandler.subject_id + ':' + Date.now(),
        slotKey: 'holdings_review_handler:' + nextHandler.subject_id,
        payload: { requestId: req.id, kind: 'holdings_review_reassigned' },
      });
    }

    await txControl.commit(client);
    return {
      ok: true,
      requestId: req.id,
      assignedHandlerUsername: nextHandler ? nextHandler.username : '',
    };
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    throw e;
  } finally {
    client.release();
  }
}

function normalizeReportContent(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const stockAnalyses = Array.isArray(src.stockAnalyses)
    ? src.stockAnalyses.slice(0, 200).map(function (item) {
      return {
        secKey: cleanText(item && item.secKey, 64),
        code: cleanText(item && item.code, 32),
        name: cleanText(item && item.name, 80),
        commentary: cleanText(item && item.commentary, 4000),
        dataLimitation: cleanText(item && item.dataLimitation, 500),
      };
    })
    : [];
  return {
    overallJudgement: cleanText(src.overallJudgement, 6000),
    riskHighlights: cleanText(src.riskHighlights, 4000),
    reviewConditions: cleanText(src.reviewConditions, 3000),
    stockAnalyses: stockAnalyses,
    disclaimer: COMPLIANCE_DISCLAIMER,
  };
}

async function saveDraft(authUser, requestIdRaw, params) {
  const actorSubjectId = authUser && authUser.subject_identity;
  const actorUsername = authUser && authUser.username;
  if (!actorSubjectId || !actorUsername) throw createError(401, '未登录');
  if (!hasPerm(authUser, 'holdings_review.handle')) {
    throw createError(403, '无权限：需要 holdings_review.handle 权限', {
      denied: 'permission',
      permission: 'holdings_review.handle',
    });
  }
  const requestId = normalizeId(requestIdRaw, '申请编号');
  const p = params || {};
  const expectedRevision = parseInt(p.expectedRevision, 10);
  if (!Number.isFinite(expectedRevision) || expectedRevision < 0) {
    throw createError(400, '缺少草稿修订号 expectedRevision');
  }
  const content = normalizeReportContent(p.draft);

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const req = await repo.lockRequestById(client, requestId);
    if (!req) throw createError(404, '未找到对应的持仓分析申请');
    if (req.assigned_handler_subject_id !== actorSubjectId) {
      throw createError(403, '仅当前负责处理人可保存草稿');
    }
    if (req.paused_by_revocation) {
      throw createError(409, '该申请因会员核对撤回处于暂停状态，暂不可保存草稿');
    }
    if (req.status === 'withdrawn' || req.status === 'declined') {
      throw createError(409, '已关闭的申请不可保存草稿');
    }
    if (Number(req.draft_revision) !== expectedRevision) {
      throw createError(409, '草稿已在其他窗口更新（当前修订号 ' + req.draft_revision + '），请刷新核对后再保存', {
        code: 'DRAFT_REVISION_CONFLICT',
        currentRevision: Number(req.draft_revision),
      });
    }

    // 锁定当前已落库财报基线（供发布前复核比对）
    const fin = await financialsSvc.evaluateHoldingsFinancials({
      holdings: (req.snapshot_payload && req.snapshot_payload.holdings) || [],
    }, client);

    const updated = await repo.updateRequestDraft(client, {
      id: req.id,
      expectedRevision: expectedRevision,
      draftPayload: content,
      draftFinancialBaselines: fin.baselines,
      actorUsername: actorUsername,
    });
    if (!updated) {
      throw createError(409, '草稿修订号冲突，请刷新后重试', { code: 'DRAFT_REVISION_CONFLICT' });
    }

    await repo.insertEvent(client, {
      requestId: req.id,
      eventType: 'draft_saved',
      actorSubjectId: actorSubjectId,
      actorUsername: actorUsername,
      detail: '保存报告草稿（修订号 #' + updated.draft_revision + '）',
      metadata: { draftRevision: updated.draft_revision },
    });

    await txControl.commit(client);
    return {
      ok: true,
      requestId: req.id,
      status: updated.status,
      draftRevision: Number(updated.draft_revision),
      draftUpdatedAt: updated.draft_updated_at,
      financialBaselines: fin.baselines,
    };
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    throw e;
  } finally {
    client.release();
  }
}

async function requestMoreInfo(authUser, requestIdRaw, promptRaw) {
  const actorSubjectId = authUser && authUser.subject_identity;
  const actorUsername = authUser && authUser.username;
  if (!actorSubjectId || !actorUsername) throw createError(401, '未登录');
  if (!hasPerm(authUser, 'holdings_review.handle')) {
    throw createError(403, '无权限：需要 holdings_review.handle 权限', {
      denied: 'permission',
      permission: 'holdings_review.handle',
    });
  }
  const requestId = normalizeId(requestIdRaw, '申请编号');
  const prompt = cleanText(promptRaw, 1000);
  if (!prompt) throw createError(400, '请填写需要会员补充说明的内容');

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const req = await repo.lockRequestById(client, requestId);
    if (!req) throw createError(404, '未找到对应的持仓分析申请');
    if (req.assigned_handler_subject_id !== actorSubjectId) {
      throw createError(403, '仅当前负责处理人可要求补充说明');
    }
    if (req.paused_by_revocation) {
      throw createError(409, '该申请处于暂停状态，暂不可操作');
    }
    if (req.status !== 'submitted' && req.status !== 'in_review') {
      throw createError(409, '当前状态不可转入待补说明');
    }

    await repo.updateRequestState(client, {
      id: req.id,
      status: 'needs_info',
      needsInfoPrompt: prompt,
    });
    await repo.insertEvent(client, {
      requestId: req.id,
      eventType: 'needs_info',
      actorSubjectId: actorSubjectId,
      actorUsername: actorUsername,
      detail: '处理人请求会员补充说明：' + prompt.slice(0, 120),
    });

    const member = await repo.selectUserBySubjectId(req.subject_id, client);
    if (member && member.status === 'active') {
      await notifyUserInTx(client, {
        recipient: member,
        title: '您的持仓分析申请需要补充说明',
        body: '您的持仓分析申请（#' + req.id + '）需要补充文字说明，请打开持仓分析页面查看并回复。',
        targetKind: 'holdings_review_report',
        targetId: req.id,
        dedupeKey: 'holdings_review.needs_info:' + req.id + ':' + member.subject_id + ':' + Date.now(),
        slotKey: 'holdings_review_member:' + member.subject_id,
        payload: { requestId: req.id, kind: 'holdings_review_needs_info' },
      });
    }

    await txControl.commit(client);
    return { ok: true, requestId: req.id, status: 'needs_info' };
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    throw e;
  } finally {
    client.release();
  }
}

async function declineRequest(authUser, requestIdRaw, reasonRaw) {
  const actorSubjectId = authUser && authUser.subject_identity;
  const actorUsername = authUser && authUser.username;
  if (!actorSubjectId || !actorUsername) throw createError(401, '未登录');
  if (!hasPerm(authUser, 'holdings_review.handle')) {
    throw createError(403, '无权限：需要 holdings_review.handle 权限', {
      denied: 'permission',
      permission: 'holdings_review.handle',
    });
  }
  const requestId = normalizeId(requestIdRaw, '申请编号');
  const reason = cleanText(reasonRaw, 500);
  if (!reason) throw createError(400, '请填写无法受理的原因');

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const req = await repo.lockRequestById(client, requestId);
    if (!req) throw createError(404, '未找到对应的持仓分析申请');
    if (req.assigned_handler_subject_id && req.assigned_handler_subject_id !== actorSubjectId) {
      throw createError(403, '仅当前负责处理人可关闭该申请');
    }
    if (req.status !== 'submitted' && req.status !== 'in_review' && req.status !== 'needs_info') {
      throw createError(409, '当前状态不可执行无法受理关闭');
    }

    await repo.updateRequestState(client, {
      id: req.id,
      status: 'declined',
      declineReason: reason,
      quotaRefunded: !req.quota_refunded ? true : null,
      quotaRefundReason: !req.quota_refunded ? 'handler_declined' : null,
    });
    await repo.invalidateWorkbenchNotifications(client, req.id, '申请已标为无法受理并关闭');
    await repo.insertEvent(client, {
      requestId: req.id,
      eventType: 'declined',
      actorSubjectId: actorSubjectId,
      actorUsername: actorUsername,
      detail: '确认无法受理并返还原期额度：' + reason,
    });

    const member = await repo.selectUserBySubjectId(req.subject_id, client);
    if (member && member.status === 'active') {
      await notifyUserInTx(client, {
        recipient: member,
        title: '您的持仓分析申请未能受理',
        body: '您的持仓分析申请（#' + req.id + '）未能受理，原权益期额度已返还，请打开页面查看说明。',
        targetKind: 'holdings_review_report',
        targetId: req.id,
        dedupeKey: 'holdings_review.declined:' + req.id + ':' + member.subject_id,
        slotKey: 'holdings_review_member:' + member.subject_id,
        payload: { requestId: req.id, kind: 'holdings_review_declined' },
      });
    }

    await txControl.commit(client);
    return { ok: true, requestId: req.id, status: 'declined', quotaRefunded: true };
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    throw e;
  } finally {
    client.release();
  }
}

async function publishReport(authUser, requestIdRaw, params) {
  const actorSubjectId = authUser && authUser.subject_identity;
  const actorUsername = authUser && authUser.username;
  if (!actorSubjectId || !actorUsername) throw createError(401, '未登录');
  if (!hasPerm(authUser, 'holdings_review.handle')) {
    throw createError(403, '无权限：需要 holdings_review.handle 权限', {
      denied: 'permission',
      permission: 'holdings_review.handle',
    });
  }
  const requestId = normalizeId(requestIdRaw, '申请编号');
  const p = params || {};
  const revisionKind = ['initial', 'errata', 'reassessment'].indexOf(p.revisionKind) >= 0
    ? p.revisionKind
    : 'initial';
  const content = normalizeReportContent(p.content || p.draft);
  if (!content.overallJudgement) {
    throw createError(400, '请填写整体持仓判断后再发布报告');
  }

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const req = await repo.lockRequestById(client, requestId);
    if (!req) throw createError(404, '未找到对应的持仓分析申请');
    if (req.assigned_handler_subject_id !== actorSubjectId) {
      throw createError(403, '仅当前负责处理人可发布报告');
    }
    if (req.paused_by_revocation) {
      throw createError(409, '该申请因会员核对撤回处于暂停状态，暂不可发布报告');
    }
    if (req.status === 'withdrawn' || req.status === 'declined') {
      throw createError(409, '已关闭的申请不可发布报告');
    }

    if (p.expectedRevision != null && Number(req.draft_revision) !== parseInt(p.expectedRevision, 10)) {
      throw createError(409, '草稿修订号已变更，请刷新核对后再发布', {
        code: 'DRAFT_REVISION_CONFLICT',
        currentRevision: Number(req.draft_revision),
      });
    }

    const existingReports = await repo.selectReportsByRequest(req.id, client);
    const prevReport = existingReports[0] || null;
    if (revisionKind === 'initial' && prevReport) {
      throw createError(409, '该申请已发布初版报告，请使用「文字勘误」或「按最新财报重评」发布新版本');
    }
    if ((revisionKind === 'errata' || revisionKind === 'reassessment') && !prevReport) {
      throw createError(400, '尚未发布初版报告，无法执行更正或重评');
    }

    let finalBaselines;
    if (revisionKind === 'errata') {
      // 仅文字勘误：继承上一版财报基线，已经触发的新财报提醒继续显示
      finalBaselines = prevReport.financial_baselines || [];
    } else {
      // 初版发布或按最新财报重评：复核草稿锁定到当前是否有实质财报变化
      const lockedBaselines = Array.isArray(req.draft_financial_baselines) && req.draft_financial_baselines.length
        ? req.draft_financial_baselines
        : null;
      const fin = await financialsSvc.evaluateHoldingsFinancials({
        holdings: (req.snapshot_payload && req.snapshot_payload.holdings) || [],
        baselines: lockedBaselines || [],
      }, client);
      if (lockedBaselines && fin.hasAlert && !p.confirmFinancialChanges) {
        throw createError(409, '草稿锁定后有标的披露了新财报或更正，请复核后再确认发布', {
          code: 'FINANCIAL_BASELINES_CHANGED',
          changedItems: fin.items.filter(function (i) { return i.alert; }),
        });
      }
      if (revisionKind === 'reassessment' && !p.confirmUpdateBaselines) {
        throw createError(400, '按最新财报重评须明确确认更新财报基线');
      }
      finalBaselines = fin.baselines;
    }

    const nextVersion = Number(req.latest_report_version || 0) + 1;
    const report = await repo.insertReport(client, {
      requestId: req.id,
      version: nextVersion,
      revisionKind: revisionKind,
      contentPayload: content,
      financialBaselines: finalBaselines,
      publishedBySubjectId: actorSubjectId,
      publishedByUsername: actorUsername,
    });

    await repo.updateRequestPublished(client, {
      id: req.id,
      version: nextVersion,
      draftPayload: content,
      financialBaselines: finalBaselines,
      actorUsername: actorUsername,
    });

    await repo.invalidateWorkbenchNotifications(client, req.id, '持仓分析报告已发布');
    await repo.insertEvent(client, {
      requestId: req.id,
      eventType: 'report_published',
      actorSubjectId: actorSubjectId,
      actorUsername: actorUsername,
      detail: '发布持仓分析报告 v' + nextVersion + '（' + revisionKind + '）',
      metadata: { version: nextVersion, revisionKind: revisionKind },
    });

    // 仅通知会员本人（按申请、报告版本、收件主体与事件去重，不泄露持仓细节）
    const member = await repo.selectUserBySubjectId(req.subject_id, client);
    if (member && member.status === 'active') {
      const title = nextVersion === 1 ? '您的持仓分析报告已发布' : '您的持仓分析报告已更新（v' + nextVersion + '）';
      const body = nextVersion === 1
        ? '您提交的持仓分析申请（#' + req.id + '）已完成并发布报告，请前往持仓分析页面查看。'
        : '您的持仓分析报告（#' + req.id + '）已发布修订版本 v' + nextVersion + '，请前往持仓分析页面查看。';
      await notifyUserInTx(client, {
        recipient: member,
        title: title,
        body: body,
        targetKind: 'holdings_review_report',
        targetId: req.id,
        dedupeKey: 'holdings_review.published:' + req.id + ':v' + nextVersion + ':' + member.subject_id,
        slotKey: 'holdings_review_member:' + member.subject_id,
        payload: { requestId: req.id, version: nextVersion, kind: 'holdings_review_published' },
      });
    }

    await txControl.commit(client);
    if (member && member.username) {
      require('./siteAnalytics').recordServerEvent('feature_result', {
        pageKey: 'holdings.review', featureKey: 'membership_review', actionKey: 'holdings_review_deliver',
        resultStatus: 'delivered', targetType: 'review',
        flowType: 'holdings_review', flowId: req.id, module: 'membership',
      }, {
        targetUsername: member.username,
        dedupeKey: `hr-deliver:${req.id}:v${nextVersion}`,
      }).catch(() => {});
    }
    return { ok: true, requestId: req.id, report: report };
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    throw e;
  } finally {
    client.release();
  }
}

// ---------- 管理员手工核对补录权益期（永久/手工角色或历史凭据不足，每期仍为 2 次）----------
async function listAdminPeriods(filters) {
  return repo.selectPeriodsForAdmin(filters);
}

async function grantManualPeriod(params) {
  const p = params || {};
  const username = cleanText(p.username, 64);
  const coverageYear = parseInt(p.coverageYear, 10);
  const evidenceNote = cleanText(p.evidenceNote, 300);
  if (!username) throw createError(400, '请填写目标账号用户名');
  if (!Number.isFinite(coverageYear) || coverageYear < 2020 || coverageYear > 2100) {
    throw createError(400, '请填写合法的权益年度（如 2026）');
  }
  if (!evidenceNote) {
    throw createError(400, '手工登记权益期必须填写核对依据说明');
  }

  const startsAt = p.startsAt
    ? (/^\d{4}-\d{2}-\d{2}$/.test(String(p.startsAt).trim())
      ? String(p.startsAt).trim() + 'T00:00:00+08:00'
      : new Date(p.startsAt).toISOString())
    : (String(coverageYear) + '-02-01T00:00:00+08:00');
  const endsAt = p.endsAt
    ? (/^\d{4}-\d{2}-\d{2}$/.test(String(p.endsAt).trim())
      ? String(p.endsAt).trim() + 'T00:00:00+08:00'
      : new Date(p.endsAt).toISOString())
    : standardYearEndIso(coverageYear);

  const startMs = new Date(startsAt).getTime();
  const endMs = new Date(endsAt).getTime();
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) {
    throw createError(400, '权益期开始时间必须早于结束时间（结束时刻不含）');
  }

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const user = await repo.selectUserByUsername(username, client);
    if (!user) throw createError(404, '目标账号不存在');
    await repo.lockUserBySubjectId(client, user.subject_id);
    const periods = await repo.lockPeriodsBySubject(client, user.subject_id);

    // 校验同一主体有效权益期不重叠（[starts_at, ends_at) 半开区间）
    for (let i = 0; i < periods.length; i++) {
      const other = periods[i];
      if (other.status !== 'active' || Number(other.coverage_year) === coverageYear) continue;
      const os = new Date(other.starts_at).getTime();
      const oe = new Date(other.ends_at).getTime();
      if (startMs < oe && os < endMs) {
        throw createError(409, '该权益期与已有的 ' + other.coverage_year + ' 年度有效权益期时间重叠，请调整起止边界');
      }
    }

    const saved = await repo.upsertPeriod(client, {
      subjectId: user.subject_id,
      username: user.username,
      coverageYear: coverageYear,
      startsAt: startsAt,
      endsAt: endsAt,
      status: 'active',
      source: 'manual_grant',
      sourceClaimIds: [],
      evidenceNote: evidenceNote,
      grantedBy: p.actor || '',
    });

    await accessRepo.insertAudit(client, {
      actor: p.actor || '',
      action: 'holdings_review_period_grant',
      target: user.username,
      requestId: p.requestId || '',
      detail: '手工核对登记持仓分析权益期（' + coverageYear + '年度，每期 2 次）：' + evidenceNote,
      metadata: {
        periodId: saved.id,
        coverageYear: coverageYear,
        startsAt: startsAt,
        endsAt: endsAt,
        evidenceNote: evidenceNote,
      },
    });

    await txControl.commit(client);
    return formatPeriodDto(saved);
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    throw e;
  } finally {
    client.release();
  }
}

module.exports = {
  CONSENT_VERSION_CURRENT,
  QUOTA_PER_PERIOD,
  COMPLIANCE_DISCLAIMER,
  deriveCoverageYearAndEnd,
  syncPeriodOnMembershipApproveInTx,
  reconcileOnMembershipRevokeInTx,
  getDefaultHandlerConfig,
  updateDefaultHandlerConfig,
  getMemberOverview,
  previewPortfolio,
  submitRequest,
  getMemberRequestDetail,
  withdrawMemberRequest,
  submitMemberSupplement,
  listWorkbenchRequests,
  getWorkbenchRequestDetail,
  claimRequest,
  reassignRequest,
  saveDraft,
  requestMoreInfo,
  declineRequest,
  publishReport,
  listAdminPeriods,
  grantManualPeriod,
  isLegacyV1Snapshot,
  tryBuildUpgradedV2Snapshot,
  upgradeLegacyRequestSnapshots,
};

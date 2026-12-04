// ========== 付费社群会员年度授权与登记核对服务（2026-12-01 权限三期 §11）==========
// 职责：批次链接生命周期、免验证码手机端登记/注册核对、批量审批/驳回/撤回事务编排、
// 到期顺延与精确回退、站内通知与严格审计。0 SQL（全部 SQL 在 membershipRepository / accessControlRepository）。
const crypto = require('crypto');
const QRCode = require('qrcode');
const { pool } = require('../db/connection');
const { registerUser, hashPwd, syncUserAccounts, getUserAuth, updateUserProfile } = require('../db');
const notifStore = require('../db/notifications');
const accessControl = require('./accessControl');
const accessRepo = require('../repositories/accessControlRepository');
const repo = require('../repositories/membershipRepository');
const txControl = require('../repositories/transactionControl');
const holdingsReviewService = require('./holdingsReviewService');

const PAID_MEMBER_ROLE = 'custom.paid_member';
const PHONE_RE = /^1[3-9]\d{9}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_LINK_DAYS = 90;
const DEFAULT_LINK_DAYS = 14;
const DEFAULT_MAX_USES = 500;

function createError(status, message, extra) {
  const err = new Error(message);
  err.status = status;
  if (extra) Object.assign(err, extra);
  return err;
}

// 上海时区 YYYY-MM-DD（严禁对 Date 做 UTC 截日）
function shanghaiTodayStr(now) {
  const d = now instanceof Date ? now : new Date();
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  const map = {};
  parts.forEach(function (p) { map[p.type] = p.value; });
  return map.year + '-' + map.month + '-' + map.day;
}

function shanghaiDateStrOf(ts) {
  if (!ts) return '';
  const d = ts instanceof Date ? ts : new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return shanghaiTodayStr(d);
}

// 默认次年 1 月 31 日（上海时区）：例如 2026-12-01 → 2027-01-31；2027-01-15 → 2028-01-31
function defaultNextJan31DateStr(now) {
  const today = shanghaiTodayStr(now);
  const year = parseInt(today.slice(0, 4), 10);
  return String(year + 1) + '-01-31';
}

function parseShanghaiEndOfDay(raw, fieldName) {
  const str = String(raw || '').trim();
  if (!str) throw createError(400, '缺少' + (fieldName || '截止日期'));
  if (DATE_RE.test(str)) {
    const iso = str + 'T23:59:59.999+08:00';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) throw createError(400, (fieldName || '日期') + '格式不合法');
    return iso;
  }
  const d = new Date(str);
  if (Number.isNaN(d.getTime())) throw createError(400, (fieldName || '日期') + '格式不合法');
  return d.toISOString();
}

function normalizePhone(raw) {
  const cleaned = String(raw || '').replace(/[\s\-]+/g, '').trim();
  if (!PHONE_RE.test(cleaned)) {
    throw createError(400, '请输入正确的 11 位中国大陆手机号');
  }
  return cleaned;
}

function normalizeNickname(raw) {
  const text = String(raw || '').normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!text || text.length > 50) {
    throw createError(400, '请填写 1~50 字的微信群昵称');
  }
  return text;
}

function generateBatchCode() {
  return crypto.randomBytes(12).toString('base64url');
}

function validateFrontendRole(role) {
  if (!role) throw createError(400, '目标角色不存在');
  if (!role.is_active) throw createError(409, '目标角色已停用');
  if (role.code === accessControl.OWNER_ROLE) {
    throw createError(400, '站点所有者角色不允许通过会员批次授予');
  }
  const perms = role.permissions || [];
  const hasAdminPerm = perms.some(function (code) {
    const meta = accessControl.PERMISSIONS[code];
    return !meta || meta.scope !== 'frontend' || meta.assignableToCustomRole !== true;
  });
  if (hasAdminPerm) {
    throw createError(400, '会员批次只允许绑定前台功能角色，不可绑定含后台管理权限的角色');
  }
}

function assertBatchOpenForClaim(batch, existingClaim) {
  if (!batch) throw createError(404, '登记链接不存在或已失效');
  if (!batch.is_active) throw createError(403, '该登记链接已关闭');
  const nowMs = Date.now();
  if (batch.link_expires_at && new Date(batch.link_expires_at).getTime() <= nowMs) {
    throw createError(403, '该登记链接已过开放期限，请联系群主获取最新链接');
  }
  const alreadyOccupiesSlot = existingClaim && (existingClaim.status === 'pending' || existingClaim.status === 'approved');
  if (!alreadyOccupiesSlot && Number(batch.claimed_count || 0) >= Number(batch.max_uses || 0)) {
    throw createError(409, '该登记链接名额已满，请联系群主确认');
  }
}

async function sendMembershipApprovedNotification(client, username, batchTitle, expiresAt) {
  const identity = await repo.selectUserNotificationIdentity(client, username);
  if (!identity || !identity.subject_id) return;
  const expDate = shanghaiDateStrOf(expiresAt);
  const title = '付费会员已开通';
  const body = '您提交的「' + String(batchTitle || '付费社群会员') + '」已核对通过，付费会员权限有效期至 ' + expDate + '。';
  const dedupeKey = 'membership_approved:' + identity.subject_id + ':' + expDate + ':' + Date.now();
  const notif = await notifStore.insertNotification(client, {
    type: 'system',
    title: title,
    body: body,
    targetKind: 'none',
    targetId: '',
    dedupeKey: dedupeKey,
    payload: { kind: 'membership_approved', expiresDate: expDate },
  });
  if (!notif || !notif.id) return;
  await notifStore.insertRecipient(client, {
    notificationId: notif.id,
    recipientSlotKey: 'membership:' + identity.subject_id,
    recipientUsername: identity.username,
    recipientIdentity: identity.account_identity || '',
    recipientSubjectId: identity.subject_id,
    status: 'delivered',
  });
}

// 事务内执行单条申请通过：校验角色、记录原绑定、顺延有效期、同步手机/昵称、写审计与通知
async function applyApproveInTx(client, claim, batch, actor, requestId, reviewNote) {
  const role = await accessRepo.selectRoleByCode(batch.role_code, client);
  validateFrontendRole(role);

  const prior = await repo.selectMemberRoleBinding(client, claim.username, claim.subject_id, batch.role_code);
  const hadPriorBinding = Boolean(prior);
  const prevExpiresAt = prior ? (prior.expires_at || null) : null;

  const grantedExpiresAt = await repo.upsertMemberRoleWithExpiration(client, {
    username: claim.username,
    subjectId: claim.subject_id,
    roleCode: batch.role_code,
    grantedBy: actor || '',
    expiresAt: batch.membership_expires_at,
  });

  await repo.updateUserVerifiedPhoneAndNickname(client, {
    username: claim.username,
    phone: claim.submitted_phone,
    nickname: claim.submitted_nickname,
  });

  await repo.updateClaimApproved(client, {
    id: claim.id,
    grantedExpiresAt: grantedExpiresAt,
    hadPriorBinding: hadPriorBinding,
    prevExpiresAt: prevExpiresAt,
    reviewedBy: actor || '',
    reviewNote: reviewNote || '',
  });

  await accessRepo.bumpAccessVersion(client, claim.username);
  await accessRepo.insertAudit(client, {
    actor: actor || '',
    action: 'membership_claim_approve',
    target: claim.username,
    requestId: requestId || '',
    detail: '核对通过社群会员（' + batch.role_code + '，有效期至 ' + shanghaiDateStrOf(grantedExpiresAt) + '）',
    metadata: {
      claimId: claim.id,
      batchId: batch.id,
      roleCode: batch.role_code,
      phone: claim.submitted_phone,
      nickname: claim.submitted_nickname,
      grantedExpiresAt: grantedExpiresAt,
      hadPriorBinding: hadPriorBinding,
      prevExpiresAt: prevExpiresAt,
    },
  });

  await sendMembershipApprovedNotification(client, claim.username, batch.title, grantedExpiresAt);
  // 同事务同步社群会员持仓分析权益期（§12.1：按主体与权益年唯一落账，续期顺延边界，复用已用次数）
  await holdingsReviewService.syncPeriodOnMembershipApproveInTx(client, {
    subjectId: claim.subject_id,
    username: claim.username,
    claimId: claim.id,
    batch: batch,
    approvedAt: new Date(),
    actor: actor || '',
  });
  return {
    claimId: claim.id,
    username: claim.username,
    roleCode: batch.role_code,
    grantedExpiresAt: grantedExpiresAt,
  };
}

// ---------- 后台：批次管理 ----------
async function createBatch(params) {
  const p = params || {};
  const title = String(p.title || '').normalize('NFC').trim();
  if (!title || title.length > 80) throw createError(400, '请填写 1~80 字的批次名称');
  const roleCode = String(p.roleCode || PAID_MEMBER_ROLE).trim();
  const requireApproval = p.requireApproval === undefined ? true : Boolean(p.requireApproval);
  const maxUsesRaw = p.maxUses === undefined || p.maxUses === null || p.maxUses === ''
    ? (requireApproval ? DEFAULT_MAX_USES : 1)
    : parseInt(p.maxUses, 10);
  if (!Number.isFinite(maxUsesRaw) || maxUsesRaw < 1 || maxUsesRaw > 10000) {
    throw createError(400, '名额上限须为 1~10000 的整数');
  }
  const membershipExpiresAt = parseShanghaiEndOfDay(
    p.membershipExpiresDate || p.membershipExpiresAt || defaultNextJan31DateStr(),
    '会员到期日'
  );
  if (new Date(membershipExpiresAt).getTime() <= Date.now()) {
    throw createError(400, '会员到期日必须晚于当前时间');
  }

  let linkExpiresAt;
  if (p.linkExpiresDate || p.linkExpiresAt) {
    linkExpiresAt = parseShanghaiEndOfDay(p.linkExpiresDate || p.linkExpiresAt, '链接截止日');
  } else {
    const linkDays = Math.min(Math.max(parseInt(p.linkValidDays, 10) || DEFAULT_LINK_DAYS, 1), MAX_LINK_DAYS);
    linkExpiresAt = new Date(Date.now() + linkDays * 24 * 60 * 60 * 1000).toISOString();
  }
  const maxLinkMs = Date.now() + (MAX_LINK_DAYS + 1) * 24 * 60 * 60 * 1000;
  if (new Date(linkExpiresAt).getTime() <= Date.now()) {
    throw createError(400, '链接截止时间必须晚于当前时间');
  }
  if (new Date(linkExpiresAt).getTime() > maxLinkMs) {
    throw createError(400, '链接开放期限最长不超过 ' + MAX_LINK_DAYS + ' 天');
  }

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const role = await accessRepo.selectRoleByCode(roleCode, client);
    validateFrontendRole(role);

    const created = await repo.insertBatch(client, {
      batchCode: generateBatchCode(),
      title: title,
      roleCode: roleCode,
      membershipExpiresAt: membershipExpiresAt,
      requireApproval: requireApproval,
      maxUses: maxUsesRaw,
      linkExpiresAt: linkExpiresAt,
      createdBy: p.actor || '',
    });

    await accessRepo.insertAudit(client, {
      actor: p.actor || '',
      action: 'membership_batch_create',
      target: created.id,
      requestId: p.requestId || '',
      detail: '新建会员登记批次：' + title + '（上限 ' + maxUsesRaw + '，到期 ' + shanghaiDateStrOf(membershipExpiresAt) + '）',
      metadata: {
        batchId: created.id,
        roleCode: roleCode,
        requireApproval: requireApproval,
        maxUses: maxUsesRaw,
        membershipExpiresAt: membershipExpiresAt,
        linkExpiresAt: linkExpiresAt,
      },
    });
    await txControl.commit(client);
    return created;
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    throw e;
  } finally {
    client.release();
  }
}

async function listBatches() {
  return repo.selectBatches();
}

async function updateBatch(params) {
  const p = params || {};
  const id = String(p.id || '').trim();
  if (!/^\d+$/.test(id)) throw createError(400, '批次编号不合法');
  const expectedVersion = p.expectedVersion == null ? null : String(p.expectedVersion);
  if (!expectedVersion) throw createError(400, '缺少并发版本 expectedVersion');

  let maxUses = null;
  if (p.maxUses !== undefined && p.maxUses !== null && p.maxUses !== '') {
    maxUses = parseInt(p.maxUses, 10);
    if (!Number.isFinite(maxUses) || maxUses < 1 || maxUses > 10000) {
      throw createError(400, '名额上限须为 1~10000 的整数');
    }
  }
  let linkExpiresAt = null;
  if (p.linkExpiresDate || p.linkExpiresAt) {
    linkExpiresAt = parseShanghaiEndOfDay(p.linkExpiresDate || p.linkExpiresAt, '链接截止日');
  }
  const title = p.title !== undefined ? String(p.title).normalize('NFC').trim() : null;
  if (title !== null && (!title || title.length > 80)) throw createError(400, '批次名称须为 1~80 字');

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const locked = await repo.lockBatchById(client, id);
    if (!locked) throw createError(404, '登记批次不存在');
    if (locked.config_version !== expectedVersion) {
      throw createError(409, '批次配置已被其他操作修改，请刷新后再试');
    }
    if (maxUses !== null && maxUses < Number(locked.claimed_count || 0)) {
      throw createError(400, '名额上限不能小于当前已登记人数（' + locked.claimed_count + '）');
    }
    const updated = await repo.updateBatch(client, {
      id: id,
      title: title,
      isActive: p.isActive === undefined ? null : Boolean(p.isActive),
      maxUses: maxUses,
      linkExpiresAt: linkExpiresAt,
    });
    await accessRepo.insertAudit(client, {
      actor: p.actor || '',
      action: 'membership_batch_update',
      target: id,
      requestId: p.requestId || '',
      detail: '更新会员登记批次：' + updated.title + '（启用=' + updated.is_active + '）',
      metadata: {
        before: { isActive: locked.is_active, maxUses: locked.max_uses, linkExpiresAt: locked.link_expires_at },
        after: { isActive: updated.is_active, maxUses: updated.max_uses, linkExpiresAt: updated.link_expires_at },
      },
    });
    await txControl.commit(client);
    return updated;
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    throw e;
  } finally {
    client.release();
  }
}

async function generateBatchQrCode(id, fallbackOrigin) {
  if (!/^\d+$/.test(String(id || ''))) throw createError(400, '批次编号不合法');
  const batch = await repo.selectBatchById(id);
  if (!batch) throw createError(404, '登记批次不存在');
  const origin = String(process.env.SHARE_PUBLIC_ORIGIN || fallbackOrigin || '').trim().replace(/\/+$/, '');
  const pathUrl = '/join.html?code=' + encodeURIComponent(batch.batch_code);
  const fullUrl = origin ? (origin + pathUrl) : pathUrl;
  const dataUrl = await QRCode.toDataURL(fullUrl, { width: 320, margin: 2 });
  return { batchId: batch.id, batchCode: batch.batch_code, url: fullUrl, dataUrl: dataUrl };
}

// ---------- 前台：批次摘要、免验证码一步注册登记、老号续期登记 ----------
async function getPublicBatchInfo(batchCode, currentUser) {
  const code = String(batchCode || '').trim();
  if (!code || code.length > 64) throw createError(404, '登记链接不存在');
  const batch = await repo.selectBatchByCode(code);
  if (!batch) throw createError(404, '登记链接不存在或已失效');

  const nowMs = Date.now();
  const linkExpired = batch.link_expires_at && new Date(batch.link_expires_at).getTime() <= nowMs;
  const remainingSlots = Math.max(Number(batch.max_uses || 0) - Number(batch.claimed_count || 0), 0);

  let myClaim = null;
  let currentMember = null;
  if (currentUser && currentUser.username) {
    const auth = await getUserAuth(currentUser.username);
    if (auth && auth.subject_identity) {
      myClaim = await repo.selectClaimByBatchAndSubject(batch.id, auth.subject_identity);
      const access = await accessControl.loadSubjectAccess(currentUser.username);
      const roleExp = access.roleExpirations && access.roleExpirations[batch.role_code]
        ? access.roleExpirations[batch.role_code]
        : null;
      const hasRole = (access.roles || []).indexOf(batch.role_code) >= 0;
      currentMember = {
        username: currentUser.username,
        phone: auth.phone || '',
        nickname: currentUser.nickname || '',
        hasActiveRole: hasRole,
        currentExpiresDate: roleExp ? shanghaiDateStrOf(roleExp) : (hasRole ? '永久' : ''),
      };
    }
  }

  const canSubmit = Boolean(batch.is_active) && !linkExpired
    && (remainingSlots > 0 || (myClaim && (myClaim.status === 'pending' || myClaim.status === 'approved')));

  return {
    batchCode: batch.batch_code,
    title: batch.title,
    roleName: batch.role_name || '付费会员',
    membershipExpiresDate: shanghaiDateStrOf(batch.membership_expires_at),
    requireApproval: Boolean(batch.require_approval),
    isActive: Boolean(batch.is_active),
    linkExpired: Boolean(linkExpired),
    quotaFull: remainingSlots <= 0,
    canSubmit: canSubmit,
    currentMember: currentMember,
    myClaim: myClaim ? {
      status: myClaim.status,
      submittedPhone: myClaim.submitted_phone,
      submittedNickname: myClaim.submitted_nickname,
      grantedExpiresDate: myClaim.granted_expires_at ? shanghaiDateStrOf(myClaim.granted_expires_at) : '',
      reviewNote: myClaim.review_note || '',
      updatedAt: myClaim.updated_at,
    } : null,
  };
}

async function submitClaimForAuthenticatedUser(params) {
  const p = params || {};
  const batchCode = String(p.batchCode || '').trim();
  const phone = normalizePhone(p.phone);
  const nickname = normalizeNickname(p.nickname);
  const username = String(p.username || '').trim();
  const registrationMode = p.registrationMode === 'new_user' ? 'new_user' : 'existing';

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const batch = await repo.lockBatchByCode(client, batchCode);
    const user = await accessRepo.lockUserRow(client, username);
    if (!user || user.status !== 'active') throw createError(403, '当前账号不可用');

    const existing = await repo.selectClaimByBatchAndSubject(batch ? batch.id : 0, user.subject_id, client);
    assertBatchOpenForClaim(batch, existing);

    if (existing && existing.status === 'approved') {
      await txControl.commit(client);
      return {
        status: 'approved',
        alreadyApproved: true,
        grantedExpiresDate: shanghaiDateStrOf(existing.granted_expires_at || batch.membership_expires_at),
      };
    }

    const needSlot = !existing || existing.status === 'rejected' || existing.status === 'revoked';
    if (needSlot) {
      await repo.adjustBatchClaimedCount(client, batch.id, 1);
    }

    const claim = await repo.upsertClaim(client, {
      batchId: batch.id,
      username: user.username,
      subjectId: user.subject_id,
      submittedPhone: phone,
      submittedNickname: nickname,
      registrationMode: existing ? existing.registration_mode : registrationMode,
      status: 'pending',
    });

    if (!batch.require_approval) {
      const approved = await applyApproveInTx(
        client,
        claim,
        batch,
        'batch_auto:' + batch.id,
        p.requestId || '',
        '单人免审批次自动开通'
      );
      await txControl.commit(client);
      return {
        status: 'approved',
        autoApproved: true,
        claimId: claim.id,
        grantedExpiresDate: shanghaiDateStrOf(approved.grantedExpiresAt),
      };
    }

    await txControl.commit(client);
    return {
      status: 'pending',
      autoApproved: false,
      claimId: claim.id,
      membershipExpiresDate: shanghaiDateStrOf(batch.membership_expires_at),
    };
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    throw e;
  } finally {
    client.release();
  }
}

// 持有效批次码免邮箱验证码注册（默认以 11 位手机号作为登录账号 username）
async function registerAndClaim(params) {
  const p = params || {};
  const batchCode = String(p.batchCode || '').trim();
  const phone = normalizePhone(p.phone);
  const nickname = normalizeNickname(p.nickname);
  const password = String(p.password || '').normalize('NFC');
  if (password.length < 6 || password.length > 128) {
    throw createError(400, '密码需为 6~128 位');
  }

  // 前置校验批次状态，避免无效/过期/满额批次被用来绕过公网注册限制
  const preBatch = await repo.selectBatchByCode(batchCode);
  assertBatchOpenForClaim(preBatch, null);

  // 检查是否已存在同名账号（手机号本身就是登录账号）
  const existingAuth = await getUserAuth(phone);
  if (existingAuth) {
    throw createError(409, '该手机号已注册过网站账号，请切换到「已有账号登录登记」', {
      code: 'PHONE_ALREADY_REGISTERED',
    });
  }

  const inserted = await registerUser(phone, hashPwd(password), ['默认账户']);
  if (!inserted) {
    throw createError(409, '该手机号已注册过网站账号，请切换到「已有账号登录登记」', {
      code: 'PHONE_ALREADY_REGISTERED',
    });
  }
  await updateUserProfile(phone, { nickname: nickname, phone: phone });
  await syncUserAccounts(phone, ['默认账户']).catch(function () {});

  const createdAuth = await getUserAuth(phone);
  const claimResult = await submitClaimForAuthenticatedUser({
    batchCode: batchCode,
    username: phone,
    phone: phone,
    nickname: nickname,
    registrationMode: 'new_user',
    requestId: p.requestId,
  });

  return {
    user: createdAuth,
    claim: claimResult,
  };
}

// ---------- 后台：核对审批、驳回、误批撤回与导出 ----------
async function listClaims(filters) {
  const f = filters || {};
  const [total, list] = await Promise.all([
    repo.countClaims(f),
    repo.selectClaims(f),
  ]);
  return { total: total, list: list };
}

async function approveClaims(params) {
  const p = params || {};
  const rawIds = Array.isArray(p.claimIds) ? p.claimIds : [];
  const ids = Array.from(new Set(rawIds.map(function (v) { return String(v).trim(); }).filter(function (v) { return /^\d+$/.test(v); })));
  if (!ids.length) throw createError(400, '请选择至少一条待核对记录');
  if (ids.length > 200) throw createError(400, '单次批量通过最多处理 200 条');

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const claims = await repo.lockClaimsByIds(client, ids);
    if (!claims.length) throw createError(404, '未找到对应核对记录');

    // 固定锁序：先锁涉及批次，再按 username ASC 锁用户行
    const batchIds = Array.from(new Set(claims.map(function (c) { return c.batch_id; }))).sort();
    const batchMap = new Map();
    for (const bid of batchIds) {
      const b = await repo.lockBatchById(client, bid);
      if (b) batchMap.set(b.id, b);
    }
    const usernames = Array.from(new Set(claims.map(function (c) { return c.username; }))).sort();
    const lockedUsers = await accessRepo.lockUsersByUsernames(client, usernames);
    const userMap = new Map();
    lockedUsers.forEach(function (u) { userMap.set(u.username, u); });

    const approved = [];
    const skipped = [];
    for (const claim of claims) {
      if (claim.status !== 'pending') {
        skipped.push({ claimId: claim.id, username: claim.username, reason: '当前状态为 ' + claim.status });
        continue;
      }
      const u = userMap.get(claim.username);
      if (!u || u.status !== 'active' || u.subject_id !== claim.subject_id) {
        skipped.push({ claimId: claim.id, username: claim.username, reason: '账号已禁用或主体已变更' });
        continue;
      }
      const batch = batchMap.get(claim.batch_id);
      if (!batch) {
        skipped.push({ claimId: claim.id, username: claim.username, reason: '批次不存在' });
        continue;
      }
      const res = await applyApproveInTx(client, claim, batch, p.actor || '', p.requestId || '', p.reviewNote || '');
      approved.push(res);
    }

    await txControl.commit(client);
    return { approved: approved, skipped: skipped };
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    throw e;
  } finally {
    client.release();
  }
}

async function rejectClaim(params) {
  const p = params || {};
  const id = String(p.claimId || '').trim();
  if (!/^\d+$/.test(id)) throw createError(400, '记录编号不合法');
  const note = String(p.reviewNote || '').normalize('NFC').trim().slice(0, 200);

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const claim = await repo.lockClaimById(client, id);
    if (!claim) throw createError(404, '核对记录不存在');
    if (claim.status !== 'pending') throw createError(409, '仅待核对记录可执行驳回');
    await repo.lockBatchById(client, claim.batch_id);
    await repo.updateClaimStatus(client, {
      id: claim.id, status: 'rejected', reviewedBy: p.actor || '', reviewNote: note,
    });
    await repo.adjustBatchClaimedCount(client, claim.batch_id, -1);
    await accessRepo.insertAudit(client, {
      actor: p.actor || '',
      action: 'membership_claim_reject',
      target: claim.username,
      requestId: p.requestId || '',
      detail: '驳回社群会员登记：' + (note || '核对未通过'),
      metadata: { claimId: claim.id, batchId: claim.batch_id, phone: claim.submitted_phone, nickname: claim.submitted_nickname },
    });
    await txControl.commit(client);
    return { ok: true, claimId: claim.id, status: 'rejected' };
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    throw e;
  } finally {
    client.release();
  }
}

async function revokeClaim(params) {
  const p = params || {};
  const id = String(p.claimId || '').trim();
  if (!/^\d+$/.test(id)) throw createError(400, '记录编号不合法');
  const note = String(p.reviewNote || '').normalize('NFC').trim().slice(0, 200);

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const claim = await repo.lockClaimById(client, id);
    if (!claim) throw createError(404, '核对记录不存在');
    if (claim.status !== 'approved') throw createError(409, '仅已通过记录可执行撤回');

    await repo.lockBatchById(client, claim.batch_id);
    const user = await accessRepo.lockUserRow(client, claim.username);
    if (user && user.subject_id === claim.subject_id) {
      const hasNewer = await repo.hasNewerApprovedClaim(client, claim.subject_id, claim.role_code, claim.id);
      if (hasNewer) {
        throw createError(409, '该账号已有更新年度的核对通过记录，请直接撤回最新记录或在用户角色中调整');
      }
      const beforeAccess = await accessRepo.selectSubjectAccess(claim.username, client);
      const beforeHasPublish = (beforeAccess.permissions || []).indexOf('benchmark.publish') >= 0;

      await repo.restoreMemberRoleExpiration(client, {
        username: claim.username,
        subjectId: claim.subject_id,
        roleCode: claim.role_code,
        hadPriorBinding: claim.had_prior_binding,
        prevExpiresAt: claim.prev_expires_at,
        actor: p.actor || '',
      });
      await accessRepo.bumpAccessVersion(client, claim.username);

      if (beforeHasPublish) {
        const afterAccess = await accessRepo.selectSubjectAccess(claim.username, client);
        if ((afterAccess.permissions || []).indexOf('benchmark.publish') < 0) {
          await accessRepo.privatizeBenchmarksByUsernames(client, [claim.username]);
        }
      }
    }

    await repo.updateClaimStatus(client, {
      id: claim.id, status: 'revoked', reviewedBy: p.actor || '', reviewNote: note,
    });
    await repo.adjustBatchClaimedCount(client, claim.batch_id, -1);
    // 同事务重新核算持仓分析权益期：若失权则关闭待受理单并返还原期次数，已受理单暂停处理并失效待办（§12.4）
    await holdingsReviewService.reconcileOnMembershipRevokeInTx(client, {
      subjectId: claim.subject_id,
      username: claim.username,
      revokedClaimId: claim.id,
      actor: p.actor || '',
      requestId: p.requestId || '',
    });
    await accessRepo.insertAudit(client, {
      actor: p.actor || '',
      action: 'membership_claim_revoke',
      target: claim.username,
      requestId: p.requestId || '',
      detail: '撤回已通过的社群会员登记：' + (note || '人工撤回'),
      metadata: {
        claimId: claim.id,
        batchId: claim.batch_id,
        roleCode: claim.role_code,
        restoredPriorBinding: claim.had_prior_binding,
        restoredExpiresAt: claim.prev_expires_at,
      },
    });
    await txControl.commit(client);
    return { ok: true, claimId: claim.id, status: 'revoked' };
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    throw e;
  } finally {
    client.release();
  }
}

function csvCell(val) {
  const s = String(val == null ? '' : val);
  if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

async function exportApprovedClaimsCsv(batchId) {
  const bid = batchId && /^\d+$/.test(String(batchId)) ? String(batchId) : null;
  const rows = await repo.selectApprovedClaimsForExport(bid);
  const lines = ['批次,微信群昵称,手机号,网站账号,登记类型,会员到期日,核对人,核对时间'];
  rows.forEach(function (r) {
    lines.push([
      r.batch_title,
      r.submitted_nickname,
      r.submitted_phone,
      r.username,
      r.registration_mode === 'new_user' ? '新注册' : '老账号续期',
      shanghaiDateStrOf(r.granted_expires_at),
      r.reviewed_by,
      r.reviewed_at ? shanghaiDateStrOf(r.reviewed_at) : '',
    ].map(csvCell).join(','));
  });
  return '\uFEFF' + lines.join('\r\n');
}

module.exports = {
  PAID_MEMBER_ROLE,
  defaultNextJan31DateStr,
  shanghaiDateStrOf,
  createBatch,
  listBatches,
  updateBatch,
  generateBatchQrCode,
  getPublicBatchInfo,
  registerAndClaim,
  submitClaimForAuthenticatedUser,
  listClaims,
  approveClaims,
  rejectClaim,
  revokeClaim,
  exportApprovedClaimsCsv,
};

// 付费社群会员批次与登记核对仓储（2026-12-01 权限三期 §11.3）
// 职责：只放 SQL 与行映射，不放业务判定或网络调用。
const { pool } = require('../db/connection');

function runner(executor) {
  return executor && typeof executor.query === 'function' ? executor : pool;
}

// ---------- 登记批次 ----------
async function insertBatch(client, row) {
  const { rows } = await client.query(
    `INSERT INTO public.auth_membership_batches
       (batch_code, title, role_code, membership_expires_at, require_approval, max_uses, link_expires_at, is_active, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,TRUE,$8)
     RETURNING id::text AS id, batch_code, title, role_code, membership_expires_at,
               require_approval, max_uses, claimed_count, link_expires_at, is_active,
               config_version::text AS config_version, created_by, created_at, updated_at`,
    [row.batchCode, row.title, row.roleCode, row.membershipExpiresAt, Boolean(row.requireApproval),
      row.maxUses, row.linkExpiresAt, row.createdBy || '']
  );
  return rows[0];
}

async function selectBatches(executor) {
  const { rows } = await runner(executor).query(
    `SELECT b.id::text AS id, b.batch_code, b.title, b.role_code, ar.name AS role_name,
            b.membership_expires_at, b.require_approval, b.max_uses, b.claimed_count,
            b.link_expires_at, b.is_active, b.config_version::text AS config_version,
            b.created_by, b.created_at, b.updated_at,
            COUNT(c.id) FILTER (WHERE c.status = 'pending')::int AS pending_count,
            COUNT(c.id) FILTER (WHERE c.status = 'approved')::int AS approved_count
       FROM public.auth_membership_batches b
       LEFT JOIN public.auth_roles ar ON ar.code = b.role_code
       LEFT JOIN public.auth_membership_claims c ON c.batch_id = b.id
      GROUP BY b.id, b.batch_code, b.title, b.role_code, ar.name, b.membership_expires_at,
               b.require_approval, b.max_uses, b.claimed_count, b.link_expires_at,
               b.is_active, b.config_version, b.created_by, b.created_at, b.updated_at
      ORDER BY b.created_at DESC, b.id DESC`,
    []
  );
  return rows;
}

async function selectBatchByCode(batchCode, executor) {
  const { rows } = await runner(executor).query(
    `SELECT b.id::text AS id, b.batch_code, b.title, b.role_code, ar.name AS role_name, ar.is_active AS role_active,
            b.membership_expires_at, b.require_approval, b.max_uses, b.claimed_count,
            b.link_expires_at, b.is_active, b.config_version::text AS config_version,
            b.created_by, b.created_at, b.updated_at
       FROM public.auth_membership_batches b
       LEFT JOIN public.auth_roles ar ON ar.code = b.role_code
      WHERE b.batch_code = $1`,
    [batchCode]
  );
  return rows[0] || null;
}

async function selectBatchById(id, executor) {
  const { rows } = await runner(executor).query(
    `SELECT b.id::text AS id, b.batch_code, b.title, b.role_code, ar.name AS role_name, ar.is_active AS role_active,
            b.membership_expires_at, b.require_approval, b.max_uses, b.claimed_count,
            b.link_expires_at, b.is_active, b.config_version::text AS config_version,
            b.created_by, b.created_at, b.updated_at
       FROM public.auth_membership_batches b
       LEFT JOIN public.auth_roles ar ON ar.code = b.role_code
      WHERE b.id = $1::bigint`,
    [id]
  );
  return rows[0] || null;
}

async function lockBatchByCode(client, batchCode) {
  const { rows } = await client.query(
    `SELECT id::text AS id, batch_code, title, role_code, membership_expires_at,
            require_approval, max_uses, claimed_count, link_expires_at, is_active,
            config_version::text AS config_version
       FROM public.auth_membership_batches
      WHERE batch_code = $1
      FOR UPDATE`,
    [batchCode]
  );
  return rows[0] || null;
}

async function lockBatchById(client, id) {
  const { rows } = await client.query(
    `SELECT id::text AS id, batch_code, title, role_code, membership_expires_at,
            require_approval, max_uses, claimed_count, link_expires_at, is_active,
            config_version::text AS config_version
       FROM public.auth_membership_batches
      WHERE id = $1::bigint
      FOR UPDATE`,
    [id]
  );
  return rows[0] || null;
}

async function updateBatch(client, row) {
  const { rows } = await client.query(
    `UPDATE public.auth_membership_batches
        SET title = COALESCE($2, title),
            is_active = COALESCE($3, is_active),
            max_uses = COALESCE($4, max_uses),
            link_expires_at = COALESCE($5, link_expires_at),
            config_version = config_version + 1,
            updated_at = now()
      WHERE id = $1::bigint
      RETURNING id::text AS id, batch_code, title, role_code, membership_expires_at,
                require_approval, max_uses, claimed_count, link_expires_at, is_active,
                config_version::text AS config_version, created_by, created_at, updated_at`,
    [row.id, row.title == null ? null : row.title, row.isActive == null ? null : Boolean(row.isActive),
      row.maxUses == null ? null : row.maxUses, row.linkExpiresAt == null ? null : row.linkExpiresAt]
  );
  return rows[0] || null;
}

async function adjustBatchClaimedCount(client, batchId, delta) {
  await client.query(
    `UPDATE public.auth_membership_batches
        SET claimed_count = GREATEST(claimed_count + $2, 0),
            updated_at = now()
      WHERE id = $1::bigint`,
    [batchId, delta]
  );
}

// ---------- 成员登记核对记录 ----------
async function selectClaimByBatchAndSubject(batchId, subjectId, executor) {
  const { rows } = await runner(executor).query(
    `SELECT id::text AS id, batch_id::text AS batch_id, username, subject_id::text AS subject_id,
            submitted_phone, submitted_nickname, registration_mode, status,
            granted_expires_at, had_prior_binding, prev_expires_at,
            reviewed_by, reviewed_at, review_note, created_at, updated_at
       FROM public.auth_membership_claims
      WHERE batch_id = $1::bigint AND subject_id = $2::uuid`,
    [batchId, subjectId]
  );
  return rows[0] || null;
}

async function upsertClaim(client, row) {
  const { rows } = await client.query(
    `INSERT INTO public.auth_membership_claims
       (batch_id, username, subject_id, submitted_phone, submitted_nickname, registration_mode, status)
     VALUES ($1::bigint,$2,$3::uuid,$4,$5,$6,$7)
     ON CONFLICT (batch_id, subject_id) DO UPDATE
       SET submitted_phone = EXCLUDED.submitted_phone,
           submitted_nickname = EXCLUDED.submitted_nickname,
           status = EXCLUDED.status,
           reviewed_by = '',
           reviewed_at = NULL,
           review_note = '',
           updated_at = now()
     RETURNING id::text AS id, batch_id::text AS batch_id, username, subject_id::text AS subject_id,
               submitted_phone, submitted_nickname, registration_mode, status,
               granted_expires_at, had_prior_binding, prev_expires_at,
               reviewed_by, reviewed_at, review_note, created_at, updated_at`,
    [row.batchId, row.username, row.subjectId, row.submittedPhone, row.submittedNickname,
      row.registrationMode || 'existing', row.status || 'pending']
  );
  return rows[0];
}

async function lockClaimsByIds(client, ids) {
  if (!ids || !ids.length) return [];
  const { rows } = await client.query(
    `SELECT c.id::text AS id, c.batch_id::text AS batch_id, c.username, c.subject_id::text AS subject_id,
            c.submitted_phone, c.submitted_nickname, c.registration_mode, c.status,
            c.granted_expires_at, c.had_prior_binding, c.prev_expires_at,
            b.role_code, b.title AS batch_title, b.membership_expires_at
       FROM public.auth_membership_claims c
       JOIN public.auth_membership_batches b ON b.id = c.batch_id
      WHERE c.id = ANY($1::bigint[])
      ORDER BY c.batch_id ASC, c.username ASC, c.id ASC
      FOR UPDATE OF c`,
    [ids]
  );
  return rows;
}

async function lockClaimById(client, id) {
  const rows = await lockClaimsByIds(client, [id]);
  return rows[0] || null;
}

async function selectMemberRoleBinding(client, username, subjectId, roleCode) {
  const { rows } = await client.query(
    `SELECT id::text AS id, source, expires_at
       FROM public.auth_member_roles
      WHERE username = $1 AND subject_id = $2::uuid AND role_code = $3`,
    [username, subjectId, roleCode]
  );
  return rows[0] || null;
}

async function upsertMemberRoleWithExpiration(client, row) {
  const { rows } = await client.query(
    `INSERT INTO public.auth_member_roles (username, subject_id, role_code, source, granted_by, expires_at)
     VALUES ($1, $2::uuid, $3, 'membership', $4, $5)
     ON CONFLICT (subject_id, role_code) DO UPDATE
       SET expires_at = CASE
             WHEN public.auth_member_roles.expires_at IS NULL THEN NULL
             ELSE GREATEST(public.auth_member_roles.expires_at, EXCLUDED.expires_at)
           END,
           granted_by = EXCLUDED.granted_by,
           granted_at = now()
     RETURNING expires_at`,
    [row.username, row.subjectId, row.roleCode, row.grantedBy || '', row.expiresAt]
  );
  return rows[0] ? rows[0].expires_at : row.expiresAt;
}

async function restoreMemberRoleExpiration(client, row) {
  if (!row.hadPriorBinding) {
    await client.query(
      'DELETE FROM public.auth_member_roles WHERE username = $1 AND subject_id = $2::uuid AND role_code = $3',
      [row.username, row.subjectId, row.roleCode]
    );
    return;
  }
  await client.query(
    `UPDATE public.auth_member_roles
        SET expires_at = $4, granted_by = $5, granted_at = now()
      WHERE username = $1 AND subject_id = $2::uuid AND role_code = $3`,
    [row.username, row.subjectId, row.roleCode, row.prevExpiresAt || null, row.actor || '']
  );
}

async function hasNewerApprovedClaim(client, subjectId, roleCode, excludeClaimId) {
  const { rows } = await client.query(
    `SELECT 1
       FROM public.auth_membership_claims c
       JOIN public.auth_membership_batches b ON b.id = c.batch_id
      WHERE c.subject_id = $1::uuid
        AND b.role_code = $2
        AND c.status = 'approved'
        AND c.id <> $3::bigint
        AND c.reviewed_at > (SELECT reviewed_at FROM public.auth_membership_claims WHERE id = $3::bigint)
      LIMIT 1`,
    [subjectId, roleCode, excludeClaimId]
  );
  return rows.length > 0;
}

async function updateClaimApproved(client, row) {
  await client.query(
    `UPDATE public.auth_membership_claims
        SET status = 'approved',
            granted_expires_at = $2,
            had_prior_binding = $3,
            prev_expires_at = $4,
            reviewed_by = $5,
            reviewed_at = now(),
            review_note = $6,
            updated_at = now()
      WHERE id = $1::bigint`,
    [row.id, row.grantedExpiresAt, Boolean(row.hadPriorBinding), row.prevExpiresAt || null,
      row.reviewedBy || '', row.reviewNote || '']
  );
}

async function updateClaimStatus(client, row) {
  await client.query(
    `UPDATE public.auth_membership_claims
        SET status = $2,
            reviewed_by = $3,
            reviewed_at = now(),
            review_note = $4,
            updated_at = now()
      WHERE id = $1::bigint`,
    [row.id, row.status, row.reviewedBy || '', row.reviewNote || '']
  );
}

async function updateUserVerifiedPhoneAndNickname(client, row) {
  await client.query(
    `UPDATE public.users
        SET phone = $2,
            phone_verified_at = now(),
            nickname = CASE WHEN btrim($3) <> '' THEN $3 ELSE nickname END
      WHERE username = $1`,
    [row.username, row.phone, row.nickname || '']
  );
}

async function selectUserNotificationIdentity(client, username) {
  const { rows } = await client.query(
    `SELECT username, subject_id::text AS subject_id,
            COALESCE(extract(epoch FROM created_at)::text, '') AS account_identity
       FROM public.users
      WHERE username = $1`,
    [username]
  );
  return rows[0] || null;
}

async function countClaims(filters, executor) {
  const f = filters || {};
  const conds = [];
  const params = [];
  if (f.batchId) { params.push(f.batchId); conds.push('c.batch_id = $' + params.length + '::bigint'); }
  if (f.status && f.status !== 'all') { params.push(f.status); conds.push('c.status = $' + params.length); }
  if (f.search) {
    params.push('%' + String(f.search).trim() + '%');
    const idx = params.length;
    conds.push('(c.submitted_phone ILIKE $' + idx + ' OR c.submitted_nickname ILIKE $' + idx + ' OR c.username ILIKE $' + idx + ')');
  }
  const where = conds.length ? ('WHERE ' + conds.join(' AND ')) : '';
  const { rows } = await runner(executor).query(
    'SELECT COUNT(*)::int AS c FROM public.auth_membership_claims c ' + where, params
  );
  return rows[0].c;
}

async function selectClaims(filters, executor) {
  const f = filters || {};
  const conds = [];
  const params = [];
  if (f.batchId) { params.push(f.batchId); conds.push('c.batch_id = $' + params.length + '::bigint'); }
  if (f.status && f.status !== 'all') { params.push(f.status); conds.push('c.status = $' + params.length); }
  if (f.search) {
    params.push('%' + String(f.search).trim() + '%');
    const idx = params.length;
    conds.push('(c.submitted_phone ILIKE $' + idx + ' OR c.submitted_nickname ILIKE $' + idx + ' OR c.username ILIKE $' + idx + ')');
  }
  const where = conds.length ? ('WHERE ' + conds.join(' AND ')) : '';
  const limit = Math.min(Math.max(parseInt(f.limit, 10) || 50, 1), 200);
  const offset = Math.max(parseInt(f.offset, 10) || 0, 0);
  params.push(limit, offset);
  const { rows } = await runner(executor).query(
    `SELECT c.id::text AS id, c.batch_id::text AS batch_id, b.title AS batch_title, b.batch_code,
            b.role_code, ar.name AS role_name, b.membership_expires_at,
            c.username, c.subject_id::text AS subject_id, c.submitted_phone, c.submitted_nickname,
            c.registration_mode, c.status, c.granted_expires_at,
            c.reviewed_by, c.reviewed_at, c.review_note, c.created_at, c.updated_at,
            u.status AS user_status, u.nickname AS current_nickname, u.phone AS current_phone,
            COALESCE((
              SELECT array_agg(DISTINCT u2.username ORDER BY u2.username)
                FROM public.users u2
               WHERE u2.phone = c.submitted_phone
                 AND u2.username <> c.username
            ), '{}') AS duplicate_phone_usernames
       FROM public.auth_membership_claims c
       JOIN public.auth_membership_batches b ON b.id = c.batch_id
       LEFT JOIN public.auth_roles ar ON ar.code = b.role_code
       LEFT JOIN public.users u ON u.username = c.username
       ${where}
      ORDER BY (c.status <> 'pending'), c.created_at DESC, c.id DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  return rows;
}

async function selectApprovedClaimsForExport(batchId, executor) {
  const params = [];
  let where = "WHERE c.status = 'approved'";
  if (batchId) {
    params.push(batchId);
    where += ' AND c.batch_id = $1::bigint';
  }
  const { rows } = await runner(executor).query(
    `SELECT c.id::text AS id, b.title AS batch_title, c.submitted_nickname, c.submitted_phone,
            c.username, c.registration_mode, c.granted_expires_at, c.reviewed_by, c.reviewed_at
       FROM public.auth_membership_claims c
       JOIN public.auth_membership_batches b ON b.id = c.batch_id
       ${where}
      ORDER BY c.reviewed_at DESC, c.id DESC`,
    params
  );
  return rows;
}

module.exports = {
  insertBatch, selectBatches, selectBatchByCode, selectBatchById,
  lockBatchByCode, lockBatchById, updateBatch, adjustBatchClaimedCount,
  selectClaimByBatchAndSubject, upsertClaim, lockClaimsByIds, lockClaimById,
  selectMemberRoleBinding, upsertMemberRoleWithExpiration, restoreMemberRoleExpiration,
  hasNewerApprovedClaim, updateClaimApproved, updateClaimStatus,
  updateUserVerifiedPhoneAndNickname, selectUserNotificationIdentity,
  countClaims, selectClaims, selectApprovedClaimsForExport,
};

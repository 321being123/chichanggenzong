// 社群会员持仓分析首版仓储（2026-12-04，方案 §12）
// 职责：只放 SQL 与行映射，不放业务判定或网络调用；事务由调用方传入 client 管理。
const { pool } = require('../db/connection');

function runner(executor) {
  return executor && typeof executor.query === 'function' ? executor : pool;
}

// ---------- 用户主体与锁 ----------
async function lockUserBySubjectId(client, subjectId) {
  const { rows } = await client.query(
    `SELECT username, subject_id::text AS subject_id, nickname, status,
            COALESCE(extract(epoch FROM created_at)::text, '') AS account_identity
       FROM public.users
      WHERE subject_id = $1::uuid
      FOR UPDATE`,
    [subjectId]
  );
  return rows[0] || null;
}

async function selectUserByUsername(username, executor) {
  const { rows } = await runner(executor).query(
    `SELECT username, subject_id::text AS subject_id, nickname, status,
            COALESCE(extract(epoch FROM created_at)::text, '') AS account_identity
       FROM public.users
      WHERE username = $1`,
    [username]
  );
  return rows[0] || null;
}

async function selectUserBySubjectId(subjectId, executor) {
  const { rows } = await runner(executor).query(
    `SELECT username, subject_id::text AS subject_id, nickname, status,
            COALESCE(extract(epoch FROM created_at)::text, '') AS account_identity
       FROM public.users
      WHERE subject_id = $1::uuid`,
    [subjectId]
  );
  return rows[0] || null;
}

// ---------- 会员角色与有效权限复核 ----------
async function selectActivePaidMemberBindings(subjectId, executor) {
  const { rows } = await runner(executor).query(
    `SELECT mr.role_code, mr.source, mr.expires_at, ar.name AS role_name
       FROM public.auth_member_roles mr
       JOIN public.auth_roles ar ON ar.code = mr.role_code AND ar.is_active = TRUE
       JOIN public.users u ON u.username = mr.username AND u.subject_id = mr.subject_id AND u.status = 'active'
      WHERE mr.subject_id = $1::uuid
        AND (mr.role_code = 'custom.paid_member' OR mr.source = 'membership')
        AND (mr.expires_at IS NULL OR mr.expires_at > now())
      ORDER BY mr.expires_at DESC NULLS FIRST`,
    [subjectId]
  );
  return rows;
}

async function userHasEffectivePermission(subjectId, permission, executor) {
  const { rows } = await runner(executor).query(
    `SELECT 1
       FROM public.auth_member_roles mr
       JOIN public.auth_roles ar ON ar.code = mr.role_code AND ar.is_active = TRUE
       JOIN public.auth_role_permissions rp ON rp.role_code = ar.code
       JOIN public.users u ON u.username = mr.username AND u.subject_id = mr.subject_id AND u.status = 'active'
      WHERE mr.subject_id = $1::uuid
        AND rp.permission = $2
        AND (mr.expires_at IS NULL OR mr.expires_at > now())
      LIMIT 1`,
    [subjectId, permission]
  );
  return rows.length > 0;
}

async function selectEligibleHandlers(executor) {
  const { rows } = await runner(executor).query(
    `SELECT DISTINCT u.username, u.subject_id::text AS subject_id, u.nickname,
            COALESCE(extract(epoch FROM u.created_at)::text, '') AS account_identity
       FROM public.users u
       JOIN public.auth_member_roles mr ON mr.username = u.username AND mr.subject_id = u.subject_id
       JOIN public.auth_roles ar ON ar.code = mr.role_code AND ar.is_active = TRUE
       JOIN public.auth_role_permissions rp ON rp.role_code = ar.code AND rp.permission = 'holdings_review.handle'
      WHERE u.status = 'active'
        AND (mr.expires_at IS NULL OR mr.expires_at > now())
      ORDER BY u.username ASC`,
    []
  );
  return rows;
}

// ---------- 权益期（holdings_review_periods）----------
async function selectPeriodsBySubject(subjectId, executor) {
  const { rows } = await runner(executor).query(
    `SELECT p.id::text AS id, p.subject_id::text AS subject_id, p.username, p.coverage_year,
            p.starts_at, p.ends_at, p.quota_limit, p.status, p.source,
            p.source_claim_ids, p.evidence_note, p.granted_by, p.created_at, p.updated_at,
            COALESCE((
              SELECT COUNT(*)::int
                FROM public.holdings_review_requests r
               WHERE r.period_id = p.id
                 AND r.quota_consumed = TRUE
                 AND r.quota_refunded = FALSE
            ), 0) AS used_count
       FROM public.holdings_review_periods p
      WHERE p.subject_id = $1::uuid
      ORDER BY p.coverage_year ASC, p.id ASC`,
    [subjectId]
  );
  return rows;
}

async function lockPeriodsBySubject(client, subjectId) {
  const { rows } = await client.query(
    `SELECT id::text AS id, subject_id::text AS subject_id, username, coverage_year,
            starts_at, ends_at, quota_limit, status, source,
            source_claim_ids, evidence_note, granted_by, created_at, updated_at
       FROM public.holdings_review_periods
      WHERE subject_id = $1::uuid
      ORDER BY coverage_year ASC, id ASC
      FOR UPDATE`,
    [subjectId]
  );
  return rows;
}

async function upsertPeriod(client, row) {
  const { rows } = await client.query(
    `INSERT INTO public.holdings_review_periods
       (subject_id, username, coverage_year, starts_at, ends_at, quota_limit, status, source,
        source_claim_ids, evidence_note, granted_by)
     VALUES ($1::uuid, $2, $3::int, $4::timestamptz, $5::timestamptz, 2, $6, $7, $8::jsonb, $9, $10)
     ON CONFLICT (subject_id, coverage_year) DO UPDATE
       SET starts_at = EXCLUDED.starts_at,
           ends_at = EXCLUDED.ends_at,
           status = EXCLUDED.status,
           source = EXCLUDED.source,
           source_claim_ids = EXCLUDED.source_claim_ids,
           evidence_note = EXCLUDED.evidence_note,
           granted_by = EXCLUDED.granted_by,
           updated_at = now()
     RETURNING id::text AS id, subject_id::text AS subject_id, username, coverage_year,
               starts_at, ends_at, quota_limit, status, source,
               source_claim_ids, evidence_note, granted_by, created_at, updated_at`,
    [
      row.subjectId, row.username, row.coverageYear, row.startsAt, row.endsAt,
      row.status || 'active', row.source || 'membership_claim',
      JSON.stringify(row.sourceClaimIds || []), row.evidenceNote || '', row.grantedBy || '',
    ]
  );
  return rows[0];
}

async function countUsedQuotaForPeriod(periodId, executor) {
  const { rows } = await runner(executor).query(
    `SELECT COUNT(*)::int AS cnt
       FROM public.holdings_review_requests
      WHERE period_id = $1::bigint
        AND quota_consumed = TRUE
        AND quota_refunded = FALSE`,
    [periodId]
  );
  return rows[0] ? rows[0].cnt : 0;
}

async function selectApprovedClaimsForSubject(subjectId, executor) {
  const { rows } = await runner(executor).query(
    `SELECT c.id::text AS id, c.batch_id::text AS batch_id, c.username, c.subject_id::text AS subject_id,
            c.status, c.granted_expires_at, c.reviewed_at, c.created_at,
            b.role_code, b.title AS batch_title, b.membership_expires_at, b.coverage_year
       FROM public.auth_membership_claims c
       JOIN public.auth_membership_batches b ON b.id = c.batch_id
      WHERE c.subject_id = $1::uuid
        AND c.status = 'approved'
      ORDER BY COALESCE(c.reviewed_at, c.created_at) ASC, c.id ASC`,
    [subjectId]
  );
  return rows;
}

async function selectPeriodsForAdmin(filters, executor) {
  const f = filters || {};
  const params = [];
  const where = [];
  if (f.username) {
    params.push('%' + String(f.username).trim() + '%');
    where.push('(p.username ILIKE $' + params.length + ' OR COALESCE(u.nickname,\'\') ILIKE $' + params.length + ')');
  }
  if (f.coverageYear) {
    params.push(parseInt(f.coverageYear, 10));
    where.push('p.coverage_year = $' + params.length + '::int');
  }
  params.push(Math.min(Math.max(parseInt(f.limit, 10) || 100, 1), 200));
  const whereSql = where.length ? ('WHERE ' + where.join(' AND ')) : '';
  const { rows } = await runner(executor).query(
    `SELECT p.id::text AS id, p.subject_id::text AS subject_id, p.username, COALESCE(u.nickname,'') AS nickname,
            p.coverage_year, p.starts_at, p.ends_at, p.quota_limit, p.status, p.source,
            p.evidence_note, p.granted_by, p.updated_at,
            COALESCE((
              SELECT COUNT(*)::int
                FROM public.holdings_review_requests r
               WHERE r.period_id = p.id AND r.quota_consumed = TRUE AND r.quota_refunded = FALSE
            ), 0) AS used_count
       FROM public.holdings_review_periods p
       JOIN public.users u ON u.username = p.username AND u.subject_id = p.subject_id
       ${whereSql}
      ORDER BY p.coverage_year DESC, p.updated_at DESC
      LIMIT $${params.length}`,
    params
  );
  return rows;
}

// ---------- 申请单（holdings_review_requests）----------
async function selectRequestBySubjectAndClientReqId(subjectId, clientRequestId, executor) {
  const { rows } = await runner(executor).query(
    `SELECT id::text AS id, subject_id::text AS subject_id, username, period_id::text AS period_id,
            coverage_year, client_request_id, request_fingerprint, status,
            paused_by_revocation, paused_reason, quota_consumed, quota_refunded,
            assigned_handler_subject_id::text AS assigned_handler_subject_id,
            assigned_handler_username, claimed_at, member_note, supplement_note,
            selected_accounts_count, excluded_accounts_count, snapshot_version, snapshot_at,
            consent_version, consented_at, latest_report_version, published_at, created_at, updated_at
       FROM public.holdings_review_requests
      WHERE subject_id = $1::uuid AND client_request_id = $2`,
    [subjectId, clientRequestId]
  );
  return rows[0] || null;
}

async function selectOpenRequestBySubject(subjectId, executor) {
  const { rows } = await runner(executor).query(
    `SELECT id::text AS id, status, period_id::text AS period_id, coverage_year,
            paused_by_revocation, created_at
       FROM public.holdings_review_requests
      WHERE subject_id = $1::uuid
        AND status IN ('submitted','in_review','needs_info')
      LIMIT 1`,
    [subjectId]
  );
  return rows[0] || null;
}

async function countRequestsBySubject(subjectId, executor) {
  const { rows } = await runner(executor).query(
    `SELECT COUNT(*)::int AS cnt FROM public.holdings_review_requests WHERE subject_id = $1::uuid`,
    [subjectId]
  );
  return rows[0] ? rows[0].cnt : 0;
}

async function insertRequest(client, row) {
  const { rows } = await client.query(
    `INSERT INTO public.holdings_review_requests (
       subject_id, username, period_id, coverage_year, client_request_id, request_fingerprint,
       status, quota_consumed, quota_refunded,
       assigned_handler_subject_id, assigned_handler_username,
       member_note, selected_accounts_count, excluded_accounts_count,
       snapshot_version, snapshot_at, snapshot_payload, member_scope_payload,
       consent_version, consented_at
     ) VALUES (
       $1::uuid, $2, $3::bigint, $4::int, $5, $6,
       'submitted', TRUE, FALSE,
       $7::uuid, $8,
       $9, $10::int, $11::int,
       $12, $13::timestamptz, $14::jsonb, $15::jsonb,
       $16, now()
     )
     RETURNING id::text AS id, subject_id::text AS subject_id, username, period_id::text AS period_id,
               coverage_year, client_request_id, request_fingerprint, status,
               assigned_handler_subject_id::text AS assigned_handler_subject_id,
               assigned_handler_username, selected_accounts_count, excluded_accounts_count,
               snapshot_version, snapshot_at, consent_version, consented_at, created_at, updated_at`,
    [
      row.subjectId, row.username, row.periodId, row.coverageYear, row.clientRequestId, row.requestFingerprint,
      row.assignedHandlerSubjectId || null, row.assignedHandlerUsername || '',
      row.memberNote || '', row.selectedAccountsCount || 0, row.excludedAccountsCount || 0,
      row.snapshotVersion || '', row.snapshotAt || new Date().toISOString(),
      JSON.stringify(row.snapshotPayload || {}), JSON.stringify(row.memberScopePayload || {}),
      row.consentVersion || 'v1',
    ]
  );
  return rows[0];
}

async function selectRequestsBySubject(subjectId, executor) {
  const { rows } = await runner(executor).query(
    `SELECT id::text AS id, period_id::text AS period_id, coverage_year, status,
            paused_by_revocation, paused_reason, quota_refunded,
            selected_accounts_count, excluded_accounts_count,
            snapshot_at, member_note, needs_info_prompt, supplement_note, decline_reason,
            latest_report_version, published_at, created_at, updated_at
       FROM public.holdings_review_requests
      WHERE subject_id = $1::uuid
      ORDER BY created_at DESC, id DESC`,
    [subjectId]
  );
  return rows;
}

async function selectRequestForMember(requestId, subjectId, executor) {
  const { rows } = await runner(executor).query(
    `SELECT id::text AS id, subject_id::text AS subject_id, username, period_id::text AS period_id,
            coverage_year, status, paused_by_revocation, paused_reason,
            quota_consumed, quota_refunded, quota_refunded_at, quota_refund_reason,
            member_note, supplement_note, supplement_updated_at, needs_info_prompt, decline_reason,
            selected_accounts_count, excluded_accounts_count,
            snapshot_version, snapshot_at, snapshot_payload, member_scope_payload,
            consent_version, consented_at, latest_report_version, published_at, created_at, updated_at
       FROM public.holdings_review_requests
      WHERE id = $1::bigint AND subject_id = $2::uuid`,
    [requestId, subjectId]
  );
  return rows[0] || null;
}

async function lockRequestById(client, requestId) {
  const { rows } = await client.query(
    `SELECT id::text AS id, subject_id::text AS subject_id, username, period_id::text AS period_id,
            coverage_year, client_request_id, status, paused_by_revocation, paused_reason,
            quota_consumed, quota_refunded, quota_refunded_at, quota_refund_reason,
            assigned_handler_subject_id::text AS assigned_handler_subject_id,
            assigned_handler_username, claimed_at,
            member_note, supplement_note, supplement_updated_at, supplement_updated_by,
            needs_info_prompt, decline_reason,
            selected_accounts_count, excluded_accounts_count,
            snapshot_version, snapshot_at, snapshot_payload, member_scope_payload,
            consent_version, consented_at,
            draft_revision, draft_payload, draft_financial_baselines, draft_updated_by, draft_updated_at,
            latest_report_version, published_at, created_at, updated_at
       FROM public.holdings_review_requests
      WHERE id = $1::bigint
      FOR UPDATE`,
    [requestId]
  );
  return rows[0] || null;
}

async function selectOpenRequestsByPeriod(client, periodId) {
  const { rows } = await client.query(
    `SELECT id::text AS id, subject_id::text AS subject_id, username, period_id::text AS period_id,
            status, paused_by_revocation, quota_consumed, quota_refunded,
            assigned_handler_subject_id::text AS assigned_handler_subject_id,
            assigned_handler_username
       FROM public.holdings_review_requests
      WHERE period_id = $1::bigint
        AND status IN ('submitted','in_review','needs_info')
      ORDER BY id ASC
      FOR UPDATE`,
    [periodId]
  );
  return rows;
}

// 工作台列表：严禁返回 snapshot_payload / member_scope_payload / draft_payload，仅返回最小分派元数据
async function selectWorkbenchRequests(filters, executor) {
  const f = filters || {};
  const params = [];
  const where = [];
  if (f.scope === 'mine') {
    params.push(f.actorSubjectId);
    where.push('r.assigned_handler_subject_id = $' + params.length + '::uuid');
  } else if (f.scope === 'unassigned') {
    where.push('r.assigned_handler_subject_id IS NULL');
    where.push("r.status IN ('submitted','in_review','needs_info')");
  } else if (f.scope === 'handleable') {
    // 仅有 holdings_review.handle 无 holdings_review.assign 时：只看待领队列 + 分派给自己的单据
    params.push(f.actorSubjectId);
    where.push('(r.assigned_handler_subject_id = $' + params.length + '::uuid OR (r.assigned_handler_subject_id IS NULL AND r.status IN (\'submitted\',\'in_review\',\'needs_info\')))');
  }
  if (f.status && f.status !== 'all') {
    if (f.status === 'open') {
      where.push("r.status IN ('submitted','in_review','needs_info')");
    } else {
      params.push(f.status);
      where.push('r.status = $' + params.length);
    }
  }
  const whereSql = where.length ? ('WHERE ' + where.join(' AND ')) : '';
  params.push(Math.min(Math.max(parseInt(f.limit, 10) || 50, 1), 200));
  const { rows } = await runner(executor).query(
    `SELECT r.id::text AS id, r.coverage_year, r.status,
            r.paused_by_revocation, r.paused_reason,
            r.assigned_handler_subject_id::text AS assigned_handler_subject_id,
            r.assigned_handler_username, r.claimed_at,
            r.selected_accounts_count, r.excluded_accounts_count,
            r.snapshot_at, r.draft_revision, r.latest_report_version,
            r.published_at, r.created_at, r.updated_at,
            COALESCE(NULLIF(u.nickname, ''), r.username) AS member_label
       FROM public.holdings_review_requests r
       LEFT JOIN public.users u ON u.username = r.username AND u.subject_id = r.subject_id
       ${whereSql}
      ORDER BY CASE WHEN r.status IN ('submitted','in_review','needs_info') THEN 0 ELSE 1 END,
               r.created_at DESC, r.id DESC
      LIMIT $${params.length}`,
    params
  );
  return rows;
}

async function countWorkbenchPending(actorSubjectId, canAssign, executor) {
  const params = [actorSubjectId];
  const scopeSql = canAssign
    ? "status IN ('submitted','in_review','needs_info') AND paused_by_revocation = FALSE"
    : "(assigned_handler_subject_id = $1::uuid OR assigned_handler_subject_id IS NULL) AND status IN ('submitted','in_review','needs_info') AND paused_by_revocation = FALSE";
  const { rows } = await runner(executor).query(
    `SELECT COUNT(*) FILTER (WHERE assigned_handler_subject_id = $1::uuid AND status IN ('submitted','in_review','needs_info') AND paused_by_revocation = FALSE)::int AS mine_pending,
            COUNT(*) FILTER (WHERE assigned_handler_subject_id IS NULL AND status IN ('submitted','in_review','needs_info') AND paused_by_revocation = FALSE)::int AS unassigned_pending,
            COUNT(*) FILTER (WHERE ${scopeSql})::int AS total_pending
       FROM public.holdings_review_requests`,
    params
  );
  return rows[0] || { mine_pending: 0, unassigned_pending: 0, total_pending: 0 };
}

// 工作台详情：返回授权范围内的真实持仓快照与草稿（#202 含会员真实账号与昵称，仍严守处理人分派归属校验）
async function selectRequestForWorkbench(requestId, executor) {
  const { rows } = await runner(executor).query(
    `SELECT r.id::text AS id, r.subject_id::text AS subject_id, r.period_id::text AS period_id,
            r.username,
            r.coverage_year, r.status, r.paused_by_revocation, r.paused_reason,
            r.assigned_handler_subject_id::text AS assigned_handler_subject_id,
            r.assigned_handler_username, r.claimed_at,
            r.member_note, r.supplement_note, r.supplement_updated_at,
            r.needs_info_prompt, r.decline_reason,
            r.selected_accounts_count, r.excluded_accounts_count,
            r.snapshot_version, r.snapshot_at, r.snapshot_payload, r.member_scope_payload,
            r.consent_version, r.consented_at,
            r.draft_revision, r.draft_payload, r.draft_financial_baselines,
            r.draft_updated_by, r.draft_updated_at,
            r.latest_report_version, r.published_at, r.created_at, r.updated_at,
            COALESCE(NULLIF(u.nickname, ''), r.username) AS member_label
       FROM public.holdings_review_requests r
       LEFT JOIN public.users u ON u.username = r.username AND u.subject_id = r.subject_id
      WHERE r.id = $1::bigint`,
    [requestId]
  );
  return rows[0] || null;
}

async function updateRequestState(client, row) {
  await client.query(
    `UPDATE public.holdings_review_requests
        SET status = COALESCE($2, status),
            paused_by_revocation = COALESCE($3, paused_by_revocation),
            paused_reason = COALESCE($4, paused_reason),
            quota_refunded = COALESCE($5, quota_refunded),
            quota_refunded_at = CASE WHEN $5 = TRUE AND quota_refunded = FALSE THEN now() ELSE quota_refunded_at END,
            quota_refund_reason = COALESCE($6, quota_refund_reason),
            needs_info_prompt = COALESCE($7, needs_info_prompt),
            decline_reason = COALESCE($8, decline_reason),
            updated_at = now()
      WHERE id = $1::bigint`,
    [
      row.id,
      row.status == null ? null : row.status,
      row.pausedByRevocation == null ? null : Boolean(row.pausedByRevocation),
      row.pausedReason == null ? null : row.pausedReason,
      row.quotaRefunded == null ? null : Boolean(row.quotaRefunded),
      row.quotaRefundReason == null ? null : row.quotaRefundReason,
      row.needsInfoPrompt == null ? null : row.needsInfoPrompt,
      row.declineReason == null ? null : row.declineReason,
    ]
  );
}

async function updateRequestAssignee(client, row) {
  await client.query(
    `UPDATE public.holdings_review_requests
        SET assigned_handler_subject_id = $2::uuid,
            assigned_handler_username = $3,
            claimed_at = CASE WHEN $4 = TRUE THEN COALESCE(claimed_at, now()) ELSE claimed_at END,
            status = COALESCE($5, status),
            updated_at = now()
      WHERE id = $1::bigint`,
    [
      row.id,
      row.handlerSubjectId || null,
      row.handlerUsername || '',
      Boolean(row.markClaimed),
      row.status || null,
    ]
  );
}

async function updateRequestSupplement(client, row) {
  await client.query(
    `UPDATE public.holdings_review_requests
        SET supplement_note = $2,
            supplement_updated_at = now(),
            supplement_updated_by = $3,
            status = 'in_review',
            updated_at = now()
      WHERE id = $1::bigint`,
    [row.id, row.supplementNote, row.actorUsername || '']
  );
}

async function updateRequestDraft(client, row) {
  const { rows } = await client.query(
    `UPDATE public.holdings_review_requests
        SET draft_payload = $3::jsonb,
            draft_financial_baselines = $4::jsonb,
            draft_revision = draft_revision + 1,
            draft_updated_by = $5,
            draft_updated_at = now(),
            status = CASE WHEN status = 'submitted' THEN 'in_review' ELSE status END,
            claimed_at = COALESCE(claimed_at, now()),
            updated_at = now()
      WHERE id = $1::bigint AND draft_revision = $2::int
      RETURNING draft_revision, status, draft_updated_at`,
    [
      row.id,
      row.expectedRevision,
      JSON.stringify(row.draftPayload || {}),
      JSON.stringify(row.draftFinancialBaselines || []),
      row.actorUsername || '',
    ]
  );
  return rows[0] || null;
}

async function updateRequestPublished(client, row) {
  await client.query(
    `UPDATE public.holdings_review_requests
        SET status = 'published',
            latest_report_version = $2::int,
            published_at = COALESCE(published_at, now()),
            draft_payload = $3::jsonb,
            draft_financial_baselines = $4::jsonb,
            draft_revision = draft_revision + 1,
            draft_updated_by = $5,
            draft_updated_at = now(),
            updated_at = now()
      WHERE id = $1::bigint`,
    [
      row.id,
      row.version,
      JSON.stringify(row.draftPayload || {}),
      JSON.stringify(row.financialBaselines || []),
      row.actorUsername || '',
    ]
  );
}

// ---------- 报告版本与操作记录 ----------
async function insertReport(client, row) {
  const { rows } = await client.query(
    `INSERT INTO public.holdings_review_reports
       (request_id, version, revision_kind, content_payload, financial_baselines,
        published_by_subject_id, published_by_username)
     VALUES ($1::bigint, $2::int, $3, $4::jsonb, $5::jsonb, $6::uuid, $7)
     RETURNING id::text AS id, request_id::text AS request_id, version, revision_kind,
               content_payload, financial_baselines, published_by_username, published_at`,
    [
      row.requestId, row.version, row.revisionKind || 'initial',
      JSON.stringify(row.contentPayload || {}), JSON.stringify(row.financialBaselines || []),
      row.publishedBySubjectId || null, row.publishedByUsername || '',
    ]
  );
  return rows[0];
}

async function selectReportsByRequest(requestId, executor) {
  const { rows } = await runner(executor).query(
    `SELECT id::text AS id, request_id::text AS request_id, version, revision_kind,
            content_payload, financial_baselines, published_by_username, published_at
       FROM public.holdings_review_reports
      WHERE request_id = $1::bigint
      ORDER BY version DESC`,
    [requestId]
  );
  return rows;
}

async function insertEvent(client, row) {
  await client.query(
    `INSERT INTO public.holdings_review_events
       (request_id, event_type, actor_subject_id, actor_username, detail, metadata)
     VALUES ($1::bigint, $2, $3::uuid, $4, $5, $6::jsonb)`,
    [
      row.requestId, row.eventType, row.actorSubjectId || null,
      row.actorUsername || '', String(row.detail || '').slice(0, 500),
      JSON.stringify(row.metadata || {}),
    ]
  );
}

async function selectEventsByRequest(requestId, executor) {
  const { rows } = await runner(executor).query(
    `SELECT id::text AS id, event_type, actor_username, detail, metadata, created_at
       FROM public.holdings_review_events
      WHERE request_id = $1::bigint
      ORDER BY id DESC
      LIMIT 100`,
    [requestId]
  );
  return rows;
}

// ---------- 默认处理人配置 ----------
async function selectDefaultHandlerConfig(executor) {
  const { rows } = await runner(executor).query(
    `SELECT value, updated_at FROM public.platform_config WHERE key = 'holdings_review_default_handler'`,
    []
  );
  return rows[0] || null;
}

async function upsertDefaultHandlerConfig(client, valueStr) {
  await client.query(
    `INSERT INTO public.platform_config (key, value, updated_at)
     VALUES ('holdings_review_default_handler', $1, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [valueStr]
  );
}

// ---------- 站内通知失效（撤回 / 改派 / 撤权）----------
async function invalidateWorkbenchNotifications(client, requestId, reason, onlySubjectId) {
  if (onlySubjectId) {
    const { rowCount } = await client.query(
      `UPDATE public.notifications n
          SET invalidated_at = COALESCE(n.invalidated_at, now()),
              invalidation_reason = $3
         FROM public.notification_recipients r
        WHERE r.notification_id = n.id
          AND n.target_kind = 'holdings_review_workbench'
          AND n.target_id = $1
          AND r.recipient_subject_id = $2::uuid
          AND n.invalidated_at IS NULL`,
      [String(requestId), onlySubjectId, String(reason || '待办状态已更新').slice(0, 200)]
    );
    return rowCount;
  }
  const { rowCount } = await client.query(
    `UPDATE public.notifications
        SET invalidated_at = COALESCE(invalidated_at, now()),
            invalidation_reason = $2
      WHERE target_kind = 'holdings_review_workbench'
        AND target_id = $1
        AND invalidated_at IS NULL`,
    [String(requestId), String(reason || '待办状态已更新').slice(0, 200)]
  );
  return rowCount;
}

// ---------- 持仓账户、仓位、已落库汇率与收盘价（纯读库）----------
async function selectUserAccountsWithMeta(username, executor) {
  const { rows } = await runner(executor).query(
    `SELECT id, account_name, cash_base::float8 AS cash_base,
            hk_rate::float8 AS hk_rate, hk_rate_updated_at, version, updated_at
       FROM public.accounts
      WHERE username = $1
      ORDER BY created_at ASC, account_name ASC`,
    [username]
  );
  return rows;
}

async function selectPositionsForAccounts(username, accountNames, executor) {
  if (!accountNames || !accountNames.length) return [];
  const { rows } = await runner(executor).query(
    `SELECT id, account_name, code, name, price::float8 AS price, quantity::float8 AS quantity,
            type, subtype, market, note, instrument_id
       FROM public.positions
      WHERE username = $1
        AND account_name = ANY($2::text[])
        AND quantity > 0
      ORDER BY account_name ASC, code ASC, id ASC`,
    [username, accountNames]
  );
  return rows;
}

async function selectLatestFxRatesToCny(currencies, executor) {
  if (!currencies || !currencies.length) return [];
  const { rows } = await runner(executor).query(
    `SELECT DISTINCT ON (base_currency)
            TRIM(base_currency) AS base_currency,
            rate::float8 AS rate,
            to_char(rate_date, 'YYYY-MM-DD') AS rate_date,
            fetched_at
       FROM market.fx_rates
      WHERE quote_currency = 'CNY'
        AND TRIM(base_currency) = ANY($1::text[])
        AND rate > 0
        AND rate_date <= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date
      ORDER BY base_currency, rate_date DESC, fetched_at DESC, source_id DESC`,
    [currencies]
  );
  return rows;
}

async function selectLatestDailyPricesForAccounts(username, accountNames, codes, executor) {
  if (!accountNames || !accountNames.length || !codes || !codes.length) return [];
  const { rows } = await runner(executor).query(
    `SELECT DISTINCT ON (code)
            code,
            price::float8 AS price,
            to_char(price_date, 'YYYY-MM-DD') AS price_date
       FROM public.daily_prices
      WHERE username = $1
        AND account_name = ANY($2::text[])
        AND code = ANY($3::text[])
        AND price > 0
      ORDER BY code, price_date DESC`,
    [username, accountNames, codes]
  );
  return rows;
}

// ---------- 证券身份、转债正股关联与财报版本查询（纯读库）----------
async function resolveInstrumentsByCodesAndIds(canonicalCodes, instrumentIds, executor) {
  const codes = Array.isArray(canonicalCodes) ? canonicalCodes.filter(Boolean) : [];
  const ids = Array.isArray(instrumentIds) ? instrumentIds.filter(function (v) { return Number.isFinite(Number(v)); }).map(Number) : [];
  if (!codes.length && !ids.length) return [];
  const { rows } = await runner(executor).query(
    `SELECT i.instrument_id::text AS instrument_id,
            upper(i.canonical_code) AS canonical_code,
            i.market,
            i.asset_class,
            i.name,
            ci.company_id::text AS company_id,
            cbp.stock_instrument_id::text AS stock_instrument_id,
            upper(si.canonical_code) AS stock_canonical_code,
            si.market AS stock_market,
            si.name AS stock_name,
            sci.company_id::text AS stock_company_id
       FROM core.instruments i
       LEFT JOIN core.company_instruments ci ON ci.instrument_id = i.instrument_id
       LEFT JOIN fundamental.convertible_bond_profiles cbp ON cbp.instrument_id = i.instrument_id
       LEFT JOIN core.instruments si ON si.instrument_id = cbp.stock_instrument_id AND si.asset_class = 'stock'
       LEFT JOIN core.company_instruments sci ON sci.instrument_id = si.instrument_id
      WHERE (array_length($1::text[], 1) > 0 AND upper(i.canonical_code) = ANY($1::text[]))
         OR (array_length($2::bigint[], 1) > 0 AND i.instrument_id = ANY($2::bigint[]))`,
    [codes.map(function (c) { return String(c).toUpperCase(); }), ids]
  );
  return rows;
}

// 读取已落库且当前查询时点可见的财报版本（A/H 分市场隔离，仅读库不触发采集）
async function selectVisibleFinancialReportsForCompanies(companyIds, executor) {
  const ids = Array.isArray(companyIds) ? companyIds.filter(function (v) { return /^\d+$/.test(String(v)); }) : [];
  if (!ids.length) return [];
  const { rows } = await runner(executor).query(
    `SELECT r.report_id::text AS report_id,
            r.company_id::text AS company_id,
            r.report_kind,
            to_char(r.period_end, 'YYYY-MM-DD') AS period_end,
            r.period_type,
            COALESCE(r.statement_scope, 'consolidated') AS statement_scope,
            to_char(r.announced_at, 'YYYY-MM-DD') AS announced_at,
            to_char(r.f_ann_date, 'YYYY-MM-DD') AS f_ann_date,
            r.report_type,
            r.update_flag,
            r.is_current_version,
            r.available_at,
            r.ingested_at,
            ds.source_code,
            r.source_version,
            upper(COALESCE(r.raw_payload->>'ts_code', '')) AS payload_ts_code,
            COALESCE((r.raw_payload->'__statement_coverage'->>'complete')::boolean, true) AS coverage_complete,
            r.raw_payload->>'report_period_label' AS report_period_label,
            r.raw_payload->>'is_restated' AS payload_is_restated,
            r.raw_payload->>'restated' AS payload_restated,
            r.raw_payload->>'correction_flag' AS payload_correction_flag
       FROM fundamental.financial_reports r
       LEFT JOIN ops.data_sources ds ON ds.source_id = r.source_id
      WHERE r.company_id = ANY($1::bigint[])
        AND (r.available_at IS NULL OR r.available_at <= now())
      ORDER BY r.company_id ASC,
               r.period_end DESC,
               CASE WHEN COALESCE((r.raw_payload->'__statement_coverage'->>'complete')::boolean, true) THEN 0 ELSE 1 END,
               CASE WHEN r.report_type = '1' THEN 0 ELSE 1 END,
               COALESCE(r.f_ann_date, r.announced_at) DESC NULLS LAST,
               CASE WHEN COALESCE(NULLIF(r.update_flag, ''), '0') = '1' THEN 0 ELSE 1 END,
               r.ingested_at DESC,
               r.report_id DESC`,
    [ids]
  );
  return rows;
}

async function selectFinancialSyncWatermarks(companyIds, executor) {
  const ids = Array.isArray(companyIds) ? companyIds.filter(function (v) { return /^\d+$/.test(String(v)); }) : [];
  if (!ids.length) return [];
  const { rows } = await runner(executor).query(
    `SELECT company_id::text AS company_id,
            MAX(last_success_date)::text AS last_success_date,
            MAX(last_source_update) AS last_source_update
       FROM ops.sync_cursors
      WHERE company_id = ANY($1::bigint[])
        AND dataset_code IN ('financial', 'financial_history')
        AND last_success_date IS NOT NULL
      GROUP BY company_id`,
    [ids]
  );
  return rows;
}

// #214：查询旧版 v1 匿名快照单据（schemaVersion 缺失或 < 2），供受控补齐脚本升级为 v2 真实持仓明细
async function selectLegacyV1Requests(requestId, executor) {
  const params = [];
  const where = ["COALESCE((snapshot_payload->>'schemaVersion')::int, 1) < 2"];
  if (requestId != null && String(requestId).trim() !== '') {
    params.push(String(requestId).trim());
    where.push('id = $' + params.length + '::bigint');
  }
  const { rows } = await runner(executor).query(
    `SELECT id::text AS id, subject_id::text AS subject_id, username, status,
            snapshot_version, snapshot_at, snapshot_payload, member_scope_payload,
            consent_version, created_at, updated_at
       FROM public.holdings_review_requests
      WHERE ${where.join(' AND ')}
      ORDER BY id ASC`,
    params
  );
  return rows;
}

async function updateRequestSnapshotPayload(client, row) {
  const { rows } = await client.query(
    `UPDATE public.holdings_review_requests
        SET snapshot_payload = $2::jsonb,
            updated_at = now()
      WHERE id = $1::bigint
      RETURNING id::text AS id, snapshot_version, updated_at`,
    [row.id, JSON.stringify(row.snapshotPayload || {})]
  );
  return rows[0] || null;
}

module.exports = {
  lockUserBySubjectId,
  selectUserByUsername,
  selectUserBySubjectId,
  selectActivePaidMemberBindings,
  userHasEffectivePermission,
  selectEligibleHandlers,
  selectPeriodsBySubject,
  lockPeriodsBySubject,
  upsertPeriod,
  countUsedQuotaForPeriod,
  selectApprovedClaimsForSubject,
  selectPeriodsForAdmin,
  selectRequestBySubjectAndClientReqId,
  selectOpenRequestBySubject,
  countRequestsBySubject,
  insertRequest,
  selectRequestsBySubject,
  selectRequestForMember,
  lockRequestById,
  selectOpenRequestsByPeriod,
  selectWorkbenchRequests,
  countWorkbenchPending,
  selectRequestForWorkbench,
  selectLegacyV1Requests,
  updateRequestSnapshotPayload,
  updateRequestState,
  updateRequestAssignee,
  updateRequestSupplement,
  updateRequestDraft,
  updateRequestPublished,
  insertReport,
  selectReportsByRequest,
  insertEvent,
  selectEventsByRequest,
  selectDefaultHandlerConfig,
  upsertDefaultHandlerConfig,
  invalidateWorkbenchNotifications,
  selectUserAccountsWithMeta,
  selectPositionsForAccounts,
  selectLatestFxRatesToCny,
  selectLatestDailyPricesForAccounts,
  resolveInstrumentsByCodesAndIds,
  selectVisibleFinancialReportsForCompanies,
  selectFinancialSyncWatermarks,
};

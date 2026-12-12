// 私人研究记录与投资复盘服务（Item 25）
// 职责：
//   - 严格主体隔离（仅本人可见）；
//   - 服务端生成 recordedAt，旧判断版本不可覆盖；
//   - clientRequestId 幂等（同载荷返回原结果，不同载荷返回 409）；
//   - expectedRevision 乐观锁（冲突返回 409，前端保留本地草稿）；
//   - 绝不产生交易、改写成本或影响净值。
'use strict';

const crypto = require('crypto');
const { withTransaction } = require('../db/transaction');
const repo = require('../repositories/researchEntryRepository');

const ALLOWED_EVIDENCE_TYPES = new Set(['article', 'selection_run', 'financial_snapshot', 'announcement', 'manual_note']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function createError(status, message, code = null, extra = null) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

function hashPayload(obj) {
  return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex');
}

function normalizeDateOrNull(value, fieldName) {
  if (value === undefined || value === null || value === '') return null;
  const text = String(value).trim();
  if (!DATE_RE.test(text)) throw createError(400, `${fieldName} 必须为 YYYY-MM-DD 格式`);
  const [y, m, d] = text.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw createError(400, `${fieldName} 不是有效日期`);
  }
  return text;
}

function normalizeEvidenceRefs(rawRefs) {
  if (rawRefs === undefined || rawRefs === null) return [];
  if (!Array.isArray(rawRefs) || rawRefs.length > 30) {
    throw createError(400, 'evidenceRefs 必须为数组且不超过 30 项');
  }
  return rawRefs.map(ref => {
    if (!ref || typeof ref !== 'object' || Array.isArray(ref)) {
      throw createError(400, '证据引用项格式错误');
    }
    const type = String(ref.type || '').trim();
    if (!ALLOWED_EVIDENCE_TYPES.has(type)) {
      throw createError(400, `不支持的证据引用类型：${type}`);
    }
    const id = String(ref.id || '').trim().slice(0, 120);
    if (!id) throw createError(400, '证据引用缺少 id');
    const asOfDate = ref.asOfDate ? normalizeDateOrNull(ref.asOfDate, 'evidenceRefs.asOfDate') : null;
    const version = ref.version != null ? String(ref.version).trim().slice(0, 64) : null;
    const label = ref.label != null ? String(ref.label).trim().slice(0, 120) : '';
    return { type, id, asOfDate, version, label };
  });
}

function requireClientRequestId(raw) {
  const id = String(raw || '').trim();
  if (!id || id.length > 120) {
    throw createError(400, '必须提供有效的 clientRequestId（1–120 字符）');
  }
  return id;
}

async function listEntries({ subjectId, instrumentId, dueBefore, cursor, limit }) {
  if (!subjectId) throw createError(401, '缺少有效登录主体');
  const instId = instrumentId != null && instrumentId !== '' ? String(instrumentId).trim() : null;
  if (instId && !/^\d+$/.test(instId)) throw createError(400, 'instrumentId 格式错误');
  const due = dueBefore ? normalizeDateOrNull(dueBefore, 'dueBefore') : null;
  const cursorId = cursor != null && cursor !== '' ? String(cursor).trim() : null;
  if (cursorId && !/^\d+$/.test(cursorId)) throw createError(400, 'cursor 格式错误');

  const res = await repo.listEntries({
    subjectId,
    instrumentId: instId,
    dueBefore: due,
    cursorId,
    limit,
  });
  return {
    items: res.items.map(r => ({
      id: r.id,
      instrumentId: r.instrument_id,
      canonicalCode: r.canonical_code,
      securityName: r.security_name,
      market: r.market,
      revision: Number(r.revision),
      recordedAt: r.recorded_at,
      reviewOn: r.review_on,
      state: r.state,
      title: r.title,
      bodyPreview: r.body_preview,
      updatedAt: r.updated_at,
    })),
    nextCursor: res.nextCursor,
  };
}

async function createEntry({ subjectId, body = {} }) {
  if (!subjectId) throw createError(401, '缺少有效登录主体');
  const clientRequestId = requireClientRequestId(body.clientRequestId);
  const instrumentId = body.instrumentId != null ? String(body.instrumentId).trim() : '';
  if (!/^\d+$/.test(instrumentId)) throw createError(400, 'instrumentId 必须为有效的内部证券编号');
  const thesis = String(body.thesis != null ? body.thesis : (body.body || '')).trim();
  if (!thesis || thesis.length > 10000) {
    throw createError(400, '判断正文不能为空且不超过 10000 字');
  }
  const title = String(body.title || '').trim().slice(0, 120);
  const reviewOn = normalizeDateOrNull(body.reviewOn, 'reviewOn');
  const evidenceRefs = normalizeEvidenceRefs(body.evidenceRefs);

  const canonicalPayload = { instrumentId, title, thesis, reviewOn, evidenceRefs };
  const payloadHash = hashPayload(canonicalPayload);

  return withTransaction(async tx => {
    const existing = await repo.findEntryByClientRequest({ subjectId, clientRequestId }, tx);
    if (existing) {
      if (existing.payload_hash !== payloadHash) {
        throw createError(409, '相同 clientRequestId 已绑定不同内容，请更换请求号后重试', 'IDEMPOTENCY_PAYLOAD_MISMATCH');
      }
      return {
        id: existing.id,
        instrumentId: existing.instrument_id,
        canonicalCode: existing.canonical_code,
        securityName: existing.security_name,
        market: existing.market,
        revision: Number(existing.revision),
        recordedAt: existing.recorded_at,
        reviewOn: existing.review_on,
        state: existing.state,
        title: existing.title,
        replayed: true,
      };
    }

    const inst = await repo.findInstrumentById(instrumentId, tx);
    if (!inst) throw createError(404, '目标证券不存在');

    const created = await repo.createEntry({
      subjectId,
      instrumentId,
      title,
      body: thesis,
      reviewOn,
      evidenceRefs,
      clientRequestId,
      payloadHash,
    }, tx);

    return {
      id: created.id,
      instrumentId: created.instrument_id,
      canonicalCode: inst.canonical_code,
      securityName: inst.name,
      market: inst.market,
      revision: Number(created.revision),
      recordedAt: created.recorded_at,
      reviewOn: created.review_on,
      state: created.state,
      title: created.title,
      replayed: false,
    };
  });
}

async function getEntryDetail({ subjectId, username, entryId }) {
  if (!subjectId) throw createError(401, '缺少有效登录主体');
  const id = String(entryId || '').trim();
  if (!/^\d+$/.test(id)) throw createError(404, '研究记录不存在');

  const detail = await repo.getEntryDetail({ subjectId, entryId: id });
  if (!detail) throw createError(404, '研究记录不存在');

  const allArticleIds = [];
  for (const v of detail.versions) {
    for (const ref of (Array.isArray(v.evidence_refs) ? v.evidence_refs : [])) {
      if (ref && ref.type === 'article' && ref.id) allArticleIds.push(ref.id);
    }
  }
  const articleVis = await repo.checkArticleVisibility({ articleIds: allArticleIds, username });

  const decorateRefs = refs => (Array.isArray(refs) ? refs : []).map(ref => {
    if (ref.type === 'article') {
      const info = articleVis.get(String(ref.id));
      if (!info || !info.visible) {
        return {
          type: 'article',
          id: ref.id,
          asOfDate: ref.asOfDate || null,
          available: false,
          availabilityLabel: '关联文章已撤回或不可见',
        };
      }
      return { ...ref, label: info.title || ref.label, available: true };
    }
    if (!ref.version && ref.type === 'financial_snapshot') {
      return { ...ref, available: false, availabilityLabel: '当时快照不可用' };
    }
    return { ...ref, available: true };
  });

  const initialVersion = detail.versions.find(v => v.kind === 'initial') || detail.versions[0] || null;
  const revisions = detail.versions.filter(v => v.kind === 'revision');
  const reviews = detail.versions.filter(v => v.kind === 'review');

  return {
    id: detail.entry.id,
    instrumentId: detail.entry.instrument_id,
    canonicalCode: detail.entry.canonical_code,
    securityName: detail.entry.security_name,
    market: detail.entry.market,
    revision: Number(detail.entry.revision),
    recordedAt: detail.entry.recorded_at,
    reviewOn: detail.entry.review_on,
    state: detail.entry.state,
    title: detail.entry.title,
    latestBody: detail.entry.latest_body,
    updatedAt: detail.entry.updated_at,
    initial: initialVersion ? {
      revision: Number(initialVersion.revision),
      body: initialVersion.body,
      evidenceRefs: decorateRefs(initialVersion.evidence_refs),
      createdAt: initialVersion.created_at,
    } : null,
    revisions: revisions.map(v => ({
      revision: Number(v.revision),
      body: v.body,
      evidenceRefs: decorateRefs(v.evidence_refs),
      nextReviewOn: v.next_review_on,
      createdAt: v.created_at,
    })),
    reviews: reviews.map(v => ({
      revision: Number(v.revision),
      conclusion: v.body,
      evidenceRefs: decorateRefs(v.evidence_refs),
      nextReviewOn: v.next_review_on,
      createdAt: v.created_at,
    })),
  };
}

async function updateEntry({ subjectId, entryId, body = {} }) {
  if (!subjectId) throw createError(401, '缺少有效登录主体');
  const id = String(entryId || '').trim();
  if (!/^\d+$/.test(id)) throw createError(404, '研究记录不存在');
  if (body.instrumentId !== undefined || body.subjectId !== undefined) {
    throw createError(400, '不允许修改研究记录的归属主体或原证券');
  }
  const clientRequestId = requireClientRequestId(body.clientRequestId);
  const expectedRevision = Number(body.expectedRevision);
  if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
    throw createError(400, '必须提供有效的 expectedRevision');
  }
  const thesis = body.thesis !== undefined
    ? String(body.thesis).trim()
    : (body.body !== undefined ? String(body.body).trim() : null);
  if (thesis !== null && (!thesis || thesis.length > 10000)) {
    throw createError(400, '判断正文不能为空且不超过 10000 字');
  }
  const title = body.title !== undefined ? String(body.title).trim().slice(0, 120) : undefined;
  const hasReviewOn = Object.prototype.hasOwnProperty.call(body, 'reviewOn');
  const reviewOn = hasReviewOn ? normalizeDateOrNull(body.reviewOn, 'reviewOn') : undefined;
  const hasEvidence = Object.prototype.hasOwnProperty.call(body, 'evidenceRefs');
  const evidenceRefs = hasEvidence ? normalizeEvidenceRefs(body.evidenceRefs) : undefined;

  if (thesis === null && title === undefined && !hasReviewOn && !hasEvidence) {
    throw createError(400, '请至少提供一个需要修订的字段');
  }

  const payloadHash = hashPayload({ kind: 'revision', title, thesis, reviewOn, evidenceRefs });

  return withTransaction(async tx => {
    const locked = await repo.lockEntryForSubject({ subjectId, entryId: id }, tx);
    if (!locked) throw createError(404, '研究记录不存在');

    const prevReq = await repo.findVersionByClientRequest({ entryId: id, clientRequestId }, tx);
    if (prevReq) {
      if (prevReq.payload_hash !== payloadHash) {
        throw createError(409, '相同 clientRequestId 已绑定不同修订内容', 'IDEMPOTENCY_PAYLOAD_MISMATCH');
      }
      return {
        id: locked.id,
        revision: Number(locked.revision),
        reviewOn: locked.review_on,
        state: locked.state,
        replayed: true,
      };
    }

    if (Number(locked.revision) !== expectedRevision) {
      throw createError(409, '研究记录已在其他窗口更新，请重新读取后合并保存', 'RESEARCH_REVISION_CONFLICT', {
        currentRevision: Number(locked.revision),
      });
    }

    const nextReviewOn = hasReviewOn ? reviewOn : locked.review_on;
    const nextState = nextReviewOn ? 'pending_review' : locked.state;
    const updated = await repo.appendVersion({
      entryId: id,
      nextRevision: Number(locked.revision) + 1,
      kind: 'revision',
      title,
      body: thesis !== null ? thesis : locked.latest_body,
      evidenceRefs: hasEvidence ? evidenceRefs : locked.latest_evidence_refs,
      reviewOn: nextReviewOn,
      state: nextState,
      clientRequestId,
      payloadHash,
    }, tx);

    return {
      id: updated.id,
      revision: Number(updated.revision),
      reviewOn: updated.review_on,
      state: updated.state,
      replayed: false,
    };
  });
}

async function addReview({ subjectId, entryId, body = {} }) {
  if (!subjectId) throw createError(401, '缺少有效登录主体');
  const id = String(entryId || '').trim();
  if (!/^\d+$/.test(id)) throw createError(404, '研究记录不存在');
  const clientRequestId = requireClientRequestId(body.clientRequestId);
  const expectedRevision = Number(body.expectedRevision);
  if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
    throw createError(400, '必须提供有效的 expectedRevision');
  }
  const conclusion = String(body.conclusion || '').trim();
  if (!conclusion || conclusion.length > 10000) {
    throw createError(400, '复盘结论不能为空且不超过 10000 字');
  }
  const nextReviewOn = normalizeDateOrNull(body.nextReviewOn, 'nextReviewOn');
  const evidenceRefs = normalizeEvidenceRefs(body.evidenceRefs);
  const payloadHash = hashPayload({ kind: 'review', conclusion, nextReviewOn, evidenceRefs });

  return withTransaction(async tx => {
    const locked = await repo.lockEntryForSubject({ subjectId, entryId: id }, tx);
    if (!locked) throw createError(404, '研究记录不存在');

    const prevReq = await repo.findVersionByClientRequest({ entryId: id, clientRequestId }, tx);
    if (prevReq) {
      if (prevReq.payload_hash !== payloadHash) {
        throw createError(409, '相同 clientRequestId 已绑定不同复盘内容', 'IDEMPOTENCY_PAYLOAD_MISMATCH');
      }
      return {
        id: locked.id,
        revision: Number(locked.revision),
        reviewOn: locked.review_on,
        state: locked.state,
        replayed: true,
      };
    }

    if (Number(locked.revision) !== expectedRevision) {
      throw createError(409, '研究记录已在其他窗口更新，请重新读取后提交复盘', 'RESEARCH_REVISION_CONFLICT', {
        currentRevision: Number(locked.revision),
      });
    }

    const nextState = nextReviewOn ? 'pending_review' : 'reviewed';
    const updated = await repo.appendVersion({
      entryId: id,
      nextRevision: Number(locked.revision) + 1,
      kind: 'review',
      title: undefined,
      body: conclusion,
      evidenceRefs,
      reviewOn: nextReviewOn,
      state: nextState,
      clientRequestId,
      payloadHash,
    }, tx);

    return {
      id: updated.id,
      revision: Number(updated.revision),
      reviewOn: updated.review_on,
      state: updated.state,
      replayed: false,
    };
  });
}

module.exports = {
  ALLOWED_EVIDENCE_TYPES,
  listEntries,
  createEntry,
  getEntryDetail,
  updateEntry,
  addReview,
};

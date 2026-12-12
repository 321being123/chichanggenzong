// 私人研究记录与投资复盘仓储（Item 25）
// 严格按 subject_id 隔离，旧版本不可覆盖；写入与版本记录同事务。
'use strict';

const { pool } = require('../db/connection');

function executorOf(tx) {
  if (!tx) return (sql, params) => pool.query(sql, params);
  return (sql, params) => tx.query(sql, params);
}

async function findInstrumentById(instrumentId, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(
    `SELECT instrument_id::text AS instrument_id, canonical_code, name, market, asset_class
       FROM core.instruments
      WHERE instrument_id = $1::bigint`,
    [String(instrumentId)]
  );
  return rows[0] || null;
}

async function findEntryByClientRequest({ subjectId, clientRequestId }, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(
    `SELECT e.id::text AS id, e.subject_id::text AS subject_id, e.instrument_id::text AS instrument_id,
            e.revision, e.recorded_at, e.review_on::text AS review_on, e.state, e.title,
            e.latest_body, e.latest_evidence_refs, e.client_request_id, e.payload_hash, e.updated_at,
            i.canonical_code, i.name AS security_name, i.market
       FROM public.research_entries e
       JOIN core.instruments i ON i.instrument_id = e.instrument_id
      WHERE e.subject_id = $1::uuid AND e.client_request_id = $2`,
    [subjectId, clientRequestId]
  );
  return rows[0] || null;
}

async function createEntry({
  subjectId,
  instrumentId,
  title,
  body,
  reviewOn,
  evidenceRefs,
  clientRequestId,
  payloadHash,
}, tx) {
  const exec = executorOf(tx);
  const state = reviewOn ? 'pending_review' : 'reviewed';
  const { rows } = await exec(
    `INSERT INTO public.research_entries
       (subject_id, instrument_id, revision, recorded_at, review_on, state, title, latest_body, latest_evidence_refs, client_request_id, payload_hash, updated_at)
     VALUES ($1::uuid, $2::bigint, 1, now(), $3::date, $4, $5, $6, $7::jsonb, $8, $9, now())
     RETURNING id::text AS id, subject_id::text AS subject_id, instrument_id::text AS instrument_id,
               revision, recorded_at, review_on::text AS review_on, state, title,
               latest_body, latest_evidence_refs, client_request_id, payload_hash, updated_at`,
    [subjectId, String(instrumentId), reviewOn || null, state, title || '', body, JSON.stringify(evidenceRefs || []), clientRequestId, payloadHash]
  );
  const entry = rows[0];
  await exec(
    `INSERT INTO public.research_entry_versions
       (entry_id, revision, kind, body, evidence_refs, next_review_on, created_at, client_request_id, payload_hash)
     VALUES ($1::bigint, 1, 'initial', $2, $3::jsonb, $4::date, $5, $6, $7)`,
    [entry.id, body, JSON.stringify(evidenceRefs || []), reviewOn || null, entry.recorded_at, clientRequestId, payloadHash]
  );
  return entry;
}

async function listEntries({ subjectId, instrumentId = null, dueBefore = null, cursorId = null, limit = 20 }, tx) {
  const exec = executorOf(tx);
  const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
  const { rows } = await exec(
    `SELECT e.id::text AS id,
            e.instrument_id::text AS instrument_id,
            i.canonical_code,
            i.name AS security_name,
            i.market,
            e.revision,
            e.recorded_at,
            e.review_on::text AS review_on,
            e.state,
            e.title,
            LEFT(e.latest_body, 240) AS body_preview,
            e.updated_at
       FROM public.research_entries e
       JOIN core.instruments i ON i.instrument_id = e.instrument_id
      WHERE e.subject_id = $1::uuid
        AND ($2::bigint IS NULL OR e.instrument_id = $2::bigint)
        AND ($3::date IS NULL OR (e.review_on IS NOT NULL AND e.review_on <= $3::date AND e.state = 'pending_review'))
        AND ($4::bigint IS NULL OR e.id < $4::bigint)
      ORDER BY e.review_on ASC NULLS LAST, e.id DESC
      LIMIT $5`,
    [subjectId, instrumentId ? String(instrumentId) : null, dueBefore || null, cursorId ? String(cursorId) : null, safeLimit + 1]
  );
  const hasMore = rows.length > safeLimit;
  const items = hasMore ? rows.slice(0, safeLimit) : rows;
  const nextCursor = hasMore && items.length ? items[items.length - 1].id : null;
  return { items, nextCursor };
}

async function getEntryDetail({ subjectId, entryId }, tx) {
  const exec = executorOf(tx);
  const entryRes = await exec(
    `SELECT e.id::text AS id, e.subject_id::text AS subject_id, e.instrument_id::text AS instrument_id,
            i.canonical_code, i.name AS security_name, i.market,
            e.revision, e.recorded_at, e.review_on::text AS review_on, e.state,
            e.title, e.latest_body, e.latest_evidence_refs, e.updated_at
       FROM public.research_entries e
       JOIN core.instruments i ON i.instrument_id = e.instrument_id
      WHERE e.id = $1::bigint AND e.subject_id = $2::uuid`,
    [String(entryId), subjectId]
  );
  const entry = entryRes.rows[0];
  if (!entry) return null;
  const verRes = await exec(
    `SELECT revision, kind, body, evidence_refs, next_review_on::text AS next_review_on, created_at
       FROM public.research_entry_versions
      WHERE entry_id = $1::bigint
      ORDER BY revision ASC`,
    [String(entryId)]
  );
  return { entry, versions: verRes.rows };
}

async function lockEntryForSubject({ subjectId, entryId }, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(
    `SELECT id::text AS id, subject_id::text AS subject_id, instrument_id::text AS instrument_id,
            revision, recorded_at, review_on::text AS review_on, state, title, latest_body, latest_evidence_refs
       FROM public.research_entries
      WHERE id = $1::bigint AND subject_id = $2::uuid
      FOR UPDATE`,
    [String(entryId), subjectId]
  );
  return rows[0] || null;
}

async function findVersionByClientRequest({ entryId, clientRequestId }, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(
    `SELECT entry_id::text AS entry_id, revision, kind, body, evidence_refs, next_review_on::text AS next_review_on,
            created_at, client_request_id, payload_hash
       FROM public.research_entry_versions
      WHERE entry_id = $1::bigint AND client_request_id = $2`,
    [String(entryId), clientRequestId]
  );
  return rows[0] || null;
}

async function appendVersion({
  entryId,
  nextRevision,
  kind,
  title,
  body,
  evidenceRefs,
  reviewOn,
  state,
  clientRequestId,
  payloadHash,
}, tx) {
  const exec = executorOf(tx);
  await exec(
    `INSERT INTO public.research_entry_versions
       (entry_id, revision, kind, body, evidence_refs, next_review_on, created_at, client_request_id, payload_hash)
     VALUES ($1::bigint, $2, $3, $4, $5::jsonb, $6::date, now(), $7, $8)`,
    [String(entryId), nextRevision, kind, body, JSON.stringify(evidenceRefs || []), reviewOn || null, clientRequestId, payloadHash]
  );
  const { rows } = await exec(
    `UPDATE public.research_entries
        SET revision = $2,
            title = COALESCE($3::text, title),
            latest_body = COALESCE($4::text, latest_body),
            latest_evidence_refs = COALESCE($5::jsonb, latest_evidence_refs),
            review_on = $6::date,
            state = $7,
            updated_at = now()
      WHERE id = $1::bigint
     RETURNING id::text AS id, revision, recorded_at, review_on::text AS review_on, state, title, latest_body, latest_evidence_refs, updated_at`,
    [String(entryId), nextRevision, title !== undefined ? title : null, kind === 'revision' ? body : null,
      evidenceRefs !== undefined ? JSON.stringify(evidenceRefs) : null, reviewOn || null, state]
  );
  return rows[0];
}

// 核对引用的文章是否仍对当前主体可见（撤稿/删除后隐藏正文，标注不可用）
async function checkArticleVisibility({ articleIds, username }, tx) {
  const ids = Array.from(new Set((articleIds || []).map(v => String(v || '').trim()).filter(Boolean)));
  if (!ids.length) return new Map();
  const exec = executorOf(tx);
  const { rows } = await exec(
    `SELECT id::text AS id, title, status, author_username
       FROM public.articles
      WHERE id::text = ANY($1::text[])`,
    [ids]
  );
  const map = new Map();
  for (const r of rows) {
    const visible = r.status === 'published' || (username && r.author_username === username);
    map.set(r.id, { exists: true, visible, title: visible ? r.title : null, status: r.status });
  }
  return map;
}

module.exports = {
  findInstrumentById,
  findEntryByClientRequest,
  createEntry,
  listEntries,
  getEntryDetail,
  lockEntryForSubject,
  findVersionByClientRequest,
  appendVersion,
  checkArticleVisibility,
};

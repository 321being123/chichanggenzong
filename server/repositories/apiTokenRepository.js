// ========== 个人开放 API 密钥数据仓储（allowSql: true, allowNetwork: false） ==========
'use strict';

const { pool } = require('../db/connection');

async function listTokensBySubject(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT token_id::text AS token_id, subject_id::text AS subject_id, username,
            name, token_prefix, scopes, expires_at, revoked_at, last_used_at, created_at,
            (token_ciphertext IS NOT NULL AND token_ciphertext <> '') AS has_ciphertext
       FROM public.user_api_tokens
      WHERE subject_id = $1::uuid
      ORDER BY created_at DESC`,
    [params.subjectId],
  );
  return rows;
}

async function countActiveTokensBySubject(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT COUNT(*)::int AS c
       FROM public.user_api_tokens
      WHERE subject_id = $1::uuid
        AND revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > now())`,
    [params.subjectId],
  );
  return rows[0] ? rows[0].c : 0;
}

async function insertToken(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `INSERT INTO public.user_api_tokens
      (token_id, subject_id, username, name, token_prefix, token_hash, token_ciphertext, scopes, expires_at)
     VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8::text[], $9)
     RETURNING token_id::text AS token_id, subject_id::text AS subject_id, username,
               name, token_prefix, scopes, expires_at, revoked_at, last_used_at, created_at,
               (token_ciphertext IS NOT NULL AND token_ciphertext <> '') AS has_ciphertext`,
    [
      params.tokenId,
      params.subjectId,
      params.username,
      params.name,
      params.tokenPrefix,
      params.tokenHash,
      params.tokenCiphertext || null,
      params.scopes,
      params.expiresAt || null,
    ],
  );
  return rows[0];
}

async function findTokenCipherByIdAndSubject(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT token_id::text AS token_id, subject_id::text AS subject_id, username,
            name, token_prefix, token_hash, token_ciphertext, scopes, expires_at, revoked_at
       FROM public.user_api_tokens
      WHERE token_id = $1::uuid AND subject_id = $2::uuid`,
    [params.tokenId, params.subjectId],
  );
  return rows[0] || null;
}

async function renameTokenBySubject(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `UPDATE public.user_api_tokens
        SET name = $3
      WHERE token_id = $1::uuid
        AND subject_id = $2::uuid
        AND revoked_at IS NULL
      RETURNING token_id::text AS token_id, subject_id::text AS subject_id, username,
                name, token_prefix, scopes, expires_at, revoked_at, last_used_at, created_at,
                (token_ciphertext IS NOT NULL AND token_ciphertext <> '') AS has_ciphertext`,
    [params.tokenId, params.subjectId, params.name],
  );
  return rows[0] || null;
}

async function revokeTokenBySubject(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `UPDATE public.user_api_tokens
        SET revoked_at = COALESCE(revoked_at, now())
      WHERE token_id = $1::uuid AND subject_id = $2::uuid
      RETURNING token_id::text AS token_id, name, token_prefix, revoked_at`,
    [params.tokenId, params.subjectId],
  );
  return rows[0] || null;
}

async function rotateTokenBySubject(params, tx) {
  const ownClient = !tx;
  const client = tx || await pool.connect();
  try {
    if (ownClient) await client.query('BEGIN');
    const existingRes = await client.query(
      `SELECT token_id::text AS token_id, subject_id::text AS subject_id, username,
              name, token_prefix, scopes, expires_at, revoked_at
         FROM public.user_api_tokens
        WHERE token_id = $1::uuid AND subject_id = $2::uuid
        FOR UPDATE`,
      [params.oldTokenId, params.subjectId],
    );
    const existing = existingRes.rows[0] || null;
    if (!existing || existing.revoked_at) {
      if (ownClient) await client.query('ROLLBACK');
      return { ok: false, reason: existing ? 'revoked' : 'not_found' };
    }
    await client.query(
      `UPDATE public.user_api_tokens
          SET revoked_at = now()
        WHERE token_id = $1::uuid AND subject_id = $2::uuid AND revoked_at IS NULL`,
      [params.oldTokenId, params.subjectId],
    );
    const nextName = params.name || existing.name;
    const nextScopes = Array.isArray(params.scopes) && params.scopes.length ? params.scopes : existing.scopes;
    const nextExpiresAt = params.hasExplicitExpiresAt ? params.expiresAt : existing.expires_at;
    const insRes = await client.query(
      `INSERT INTO public.user_api_tokens
        (token_id, subject_id, username, name, token_prefix, token_hash, token_ciphertext, scopes, expires_at)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8::text[], $9)
       RETURNING token_id::text AS token_id, subject_id::text AS subject_id, username,
                 name, token_prefix, scopes, expires_at, revoked_at, last_used_at, created_at,
                 (token_ciphertext IS NOT NULL AND token_ciphertext <> '') AS has_ciphertext`,
      [
        params.newTokenId,
        params.subjectId,
        params.username,
        nextName,
        params.tokenPrefix,
        params.tokenHash,
        params.tokenCiphertext || null,
        nextScopes,
        nextExpiresAt || null,
      ],
    );
    if (ownClient) await client.query('COMMIT');
    return { ok: true, previous: existing, created: insRes.rows[0] };
  } catch (err) {
    if (ownClient) await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    if (ownClient) client.release();
  }
}

async function findTokenWithUserByHash(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT t.token_id::text AS token_id, t.subject_id::text AS token_subject_id,
            t.username AS token_username, t.name AS token_name,
            t.token_prefix, t.token_hash, t.scopes, t.expires_at, t.revoked_at,
            u.username, u.role, u.status, u.auth_version, u.permissions,
            u.subject_id::text AS subject_identity
       FROM public.user_api_tokens t
       LEFT JOIN public.users u ON u.subject_id = t.subject_id
      WHERE t.token_hash = $1`,
    [params.tokenHash],
  );
  return rows[0] || null;
}

async function touchTokenLastUsed(params, tx) {
  const runner = tx || pool;
  await runner.query(
    `UPDATE public.user_api_tokens
        SET last_used_at = now(), last_used_ip_hash = $2
      WHERE token_id = $1::uuid`,
    [params.tokenId, params.ipHash || null],
  );
}

module.exports = {
  listTokensBySubject,
  countActiveTokensBySubject,
  insertToken,
  findTokenCipherByIdAndSubject,
  renameTokenBySubject,
  revokeTokenBySubject,
  rotateTokenBySubject,
  findTokenWithUserByHash,
  touchTokenLastUsed,
};

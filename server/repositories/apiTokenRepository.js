// ========== 个人开放 API 密钥数据仓储（allowSql: true, allowNetwork: false） ==========
'use strict';

const { pool } = require('../db/connection');

async function listOwnedAccountsByUsername(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT a.id::text AS account_id,
            a.account_name,
            COALESCE(NULLIF(ad.updated_at, ''), a.updated_at) AS data_updated_at
       FROM public.accounts a
       LEFT JOIN public.account_data ad
         ON ad.username = a.username AND ad.account_name = a.account_name
      WHERE a.username = $1
      ORDER BY a.created_at ASC NULLS LAST, a.account_name ASC`,
    [params.username],
  );
  return rows;
}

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

async function listTokenAccountGrants(params, tx) {
  const tokenIds = Array.isArray(params.tokenIds) ? params.tokenIds.filter(Boolean) : [];
  if (!tokenIds.length) return [];
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT g.token_id::text AS token_id,
            g.account_id::text AS account_id,
            g.access_level,
            g.created_at,
            a.account_name,
            a.username AS account_owner,
            COALESCE(NULLIF(ad.updated_at, ''), a.updated_at) AS data_updated_at
       FROM public.user_api_token_accounts g
       JOIN public.accounts a ON a.id = g.account_id
       LEFT JOIN public.account_data ad
         ON ad.username = a.username AND ad.account_name = a.account_name
      WHERE g.token_id = ANY($1::uuid[])
      ORDER BY a.account_name ASC, g.account_id ASC`,
    [tokenIds],
  );
  return rows;
}

async function listAuthorizedAccountsForToken(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT g.account_id::text AS account_id,
            g.access_level,
            a.account_name,
            COALESCE(NULLIF(ad.updated_at, ''), a.updated_at) AS data_updated_at
       FROM public.user_api_tokens t
       JOIN public.users u
         ON u.subject_id = t.subject_id
       JOIN public.user_api_token_accounts g
         ON g.token_id = t.token_id
       JOIN public.accounts a
         ON a.id = g.account_id AND a.username = u.username
       LEFT JOIN public.account_data ad
         ON ad.username = a.username AND ad.account_name = a.account_name
      WHERE t.token_id = $1::uuid
        AND t.subject_id = $2::uuid
        AND t.revoked_at IS NULL
        AND (t.expires_at IS NULL OR t.expires_at > now())
        AND COALESCE(u.status, 'active') = 'active'
      ORDER BY a.account_name ASC, g.account_id ASC`,
    [params.tokenId, params.subjectId],
  );
  return rows;
}

async function findAuthorizedAccountForToken(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT t.token_id::text AS token_id,
            t.scopes,
            t.revoked_at,
            t.expires_at,
            t.subject_id::text AS token_subject_id,
            u.username,
            u.status AS user_status,
            u.subject_id::text AS user_subject_id,
            g.account_id::text AS account_id,
            g.access_level,
            a.account_name,
            COALESCE(NULLIF(ad.updated_at, ''), a.updated_at) AS data_updated_at
       FROM public.user_api_tokens t
       LEFT JOIN public.users u ON u.subject_id = t.subject_id
       LEFT JOIN public.user_api_token_accounts g
         ON g.token_id = t.token_id AND g.account_id = $3
       LEFT JOIN public.accounts a
         ON a.id = g.account_id AND a.username = u.username
       LEFT JOIN public.account_data ad
         ON ad.username = a.username AND ad.account_name = a.account_name
      WHERE t.token_id = $1::uuid
        AND t.subject_id = $2::uuid`,
    [params.tokenId, params.subjectId, String(params.accountId || '')],
  );
  return rows[0] || null;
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

async function insertTokenAccountGrants(client, tokenId, grants) {
  if (!Array.isArray(grants) || !grants.length) return [];
  const inserted = [];
  for (const grant of grants) {
    const { rows } = await client.query(
      `INSERT INTO public.user_api_token_accounts (token_id, account_id, access_level)
       VALUES ($1::uuid, $2, $3)
       RETURNING token_id::text AS token_id, account_id::text AS account_id, access_level, created_at`,
      [tokenId, String(grant.account_id), String(grant.access)],
    );
    if (rows[0]) inserted.push(rows[0]);
  }
  return inserted;
}

async function insertToken(params, tx) {
  const ownClient = !tx;
  const client = tx || await pool.connect();
  try {
    if (ownClient) await client.query('BEGIN');
    const { rows } = await client.query(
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
    if (Array.isArray(params.accountGrants) && params.accountGrants.length) {
      await insertTokenAccountGrants(client, params.tokenId, params.accountGrants);
    }
    if (ownClient) await client.query('COMMIT');
    return rows[0];
  } catch (err) {
    if (ownClient) await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    if (ownClient) client.release();
  }
}

async function replaceTokenAccountGrantsBySubject(params, tx) {
  const ownClient = !tx;
  const client = tx || await pool.connect();
  try {
    if (ownClient) await client.query('BEGIN');
    const existingRes = await client.query(
      `SELECT token_id::text AS token_id, subject_id::text AS subject_id, username,
              name, token_prefix, scopes, expires_at, revoked_at, last_used_at, created_at,
              (token_ciphertext IS NOT NULL AND token_ciphertext <> '') AS has_ciphertext
         FROM public.user_api_tokens
        WHERE token_id = $1::uuid AND subject_id = $2::uuid
        FOR UPDATE`,
      [params.tokenId, params.subjectId],
    );
    const existing = existingRes.rows[0] || null;
    if (!existing) {
      if (ownClient) await client.query('ROLLBACK');
      return { ok: false, reason: 'not_found' };
    }
    if (existing.revoked_at) {
      if (ownClient) await client.query('ROLLBACK');
      return { ok: false, reason: 'revoked' };
    }
    if (params.scopes !== undefined) {
      await client.query(
        `UPDATE public.user_api_tokens
            SET scopes = $3::text[]
          WHERE token_id = $1::uuid AND subject_id = $2::uuid`,
        [params.tokenId, params.subjectId, params.scopes],
      );
      existing.scopes = params.scopes;
    }
    await client.query(
      `DELETE FROM public.user_api_token_accounts WHERE token_id = $1::uuid`,
      [params.tokenId],
    );
    await insertTokenAccountGrants(client, params.tokenId, params.accountGrants || []);
    if (ownClient) await client.query('COMMIT');
    return { ok: true, item: existing };
  } catch (err) {
    if (ownClient) await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    if (ownClient) client.release();
  }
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

    // 事务内重算仍有效的账户授权交集（只继承原授权且当前仍归属本人的账户）
    const existingGrantRes = await client.query(
      `SELECT g.account_id::text AS account_id, g.access_level AS access
         FROM public.user_api_token_accounts g
         JOIN public.accounts a ON a.id = g.account_id
        WHERE g.token_id = $1::uuid AND a.username = $2`,
      [params.oldTokenId, params.username],
    );
    const inheritedGrants = existingGrantRes.rows;

    const candidateScopes = Array.isArray(params.scopes) ? params.scopes.slice() : [];
    const availableSet = new Set(Array.isArray(params.allowedScopes) ? params.allowedScopes : candidateScopes);
    const existingScopes = Array.isArray(existing.scopes) ? existing.scopes : [];
    let finalScopes = existingScopes.filter(s => availableSet.has(s) && candidateScopes.includes(s));

    // 若包含持仓作用域但已无任何有效账户授权，移除持仓作用域
    const portfolioScope = params.portfolioScope || 'portfolio.accounts.read';
    if (finalScopes.includes(portfolioScope) && !inheritedGrants.length) {
      finalScopes = finalScopes.filter(s => s !== portfolioScope);
    }

    // 交集为空时拒绝换发，严禁回退或扩大到可用权限
    if (!finalScopes.length) {
      if (ownClient) await client.query('ROLLBACK');
      return { ok: false, reason: 'empty_intersection' };
    }

    await client.query(
      `UPDATE public.user_api_tokens
          SET revoked_at = now()
        WHERE token_id = $1::uuid AND subject_id = $2::uuid AND revoked_at IS NULL`,
      [params.oldTokenId, params.subjectId],
    );
    const nextName = params.name || existing.name;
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
        finalScopes,
        nextExpiresAt || null,
      ],
    );
    if (finalScopes.includes(portfolioScope) && inheritedGrants.length) {
      await insertTokenAccountGrants(client, params.newTokenId, inheritedGrants);
    }
    if (ownClient) await client.query('COMMIT');
    return {
      ok: true,
      previous: existing,
      created: insRes.rows[0],
      inheritedGrants: finalScopes.includes(portfolioScope) ? inheritedGrants : [],
    };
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

async function listTokenAuditLogsByActor(params, tx) {
  const runner = tx || pool;
  const limit = Math.min(Math.max(Number(params.limit) || 20, 1), 50);
  const { rows } = await runner.query(
    `SELECT action, target, detail, created_at
       FROM public.admin_audit_log
      WHERE actor = $1
        AND (action LIKE 'ks_api_token_%' OR action LIKE 'api_token_%' OR action LIKE 'open_portfolio_%')
      ORDER BY created_at DESC, id DESC
      LIMIT $2`,
    [params.username, limit],
  );
  return rows;
}

module.exports = {
  listOwnedAccountsByUsername,
  listTokensBySubject,
  listTokenAccountGrants,
  listAuthorizedAccountsForToken,
  findAuthorizedAccountForToken,
  countActiveTokensBySubject,
  insertToken,
  replaceTokenAccountGrantsBySubject,
  findTokenCipherByIdAndSubject,
  renameTokenBySubject,
  revokeTokenBySubject,
  rotateTokenBySubject,
  findTokenWithUserByHash,
  touchTokenLastUsed,
  listTokenAuditLogsByActor,
};

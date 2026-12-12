// 自选与持仓证券事件订阅仓储（Item 22）
'use strict';

const { pool } = require('../db/connection');

function executorOf(tx) {
  if (!tx) return (sql, params) => pool.query(sql, params);
  return (sql, params) => tx.query(sql, params);
}

async function readSubscriptions(subjectId, tx) {
  const exec = executorOf(tx);
  const revRes = await exec(
    `SELECT COALESCE(subscription_revision, 0)::int AS revision
       FROM public.notification_preferences
      WHERE subject_id = $1::uuid`,
    [subjectId]
  );
  const revision = revRes.rows[0] ? Number(revRes.rows[0].revision) : 0;
  const { rows } = await exec(
    `SELECT s.id::text AS id,
            s.scope,
            s.instrument_id::text AS instrument_id,
            s.event_kind,
            s.minimum_level,
            s.rule_version,
            s.effective_at,
            i.canonical_code,
            i.name AS security_name,
            i.market
       FROM public.security_event_subscriptions s
       LEFT JOIN core.instruments i ON i.instrument_id = s.instrument_id
      WHERE s.subject_id = $1::uuid
      ORDER BY s.scope ASC, s.event_kind ASC, s.instrument_id ASC NULLS FIRST, s.id ASC`,
    [subjectId]
  );
  return {
    revision,
    rules: rows.map(r => ({
      id: r.id,
      scope: r.scope,
      instrumentId: r.instrument_id || null,
      canonicalCode: r.canonical_code || null,
      securityName: r.security_name || null,
      market: r.market || null,
      eventKind: r.event_kind,
      minimumLevel: r.minimum_level,
      ruleVersion: Number(r.rule_version) || 1,
      effectiveAt: r.effective_at,
    })),
  };
}

async function resolveInstrumentsByIds(instrumentIds, tx) {
  const ids = Array.from(new Set((instrumentIds || []).map(v => String(v || '').trim()).filter(v => /^\d+$/.test(v))));
  if (!ids.length) return [];
  const exec = executorOf(tx);
  const { rows } = await exec(
    `SELECT instrument_id::text AS instrument_id, canonical_code, name, market
       FROM core.instruments
      WHERE instrument_id = ANY($1::bigint[])`,
    [ids]
  );
  return rows;
}

async function replaceSubscriptions({ subjectId, expectedRevision, rules }, tx) {
  const exec = executorOf(tx);
  await exec(
    `INSERT INTO public.notification_preferences (subject_id, subscription_revision)
     VALUES ($1::uuid, 0)
     ON CONFLICT (subject_id) DO NOTHING`,
    [subjectId]
  );
  const locked = await exec(
    `SELECT COALESCE(subscription_revision, 0)::int AS revision
       FROM public.notification_preferences
      WHERE subject_id = $1::uuid
      FOR UPDATE`,
    [subjectId]
  );
  const currentRevision = locked.rows[0] ? Number(locked.rows[0].revision) : 0;
  if (currentRevision !== expectedRevision) {
    const err = new Error('订阅规则已被其他窗口更新，请刷新后重试');
    err.status = 409;
    err.code = 'SUBSCRIPTION_REVISION_CONFLICT';
    err.currentRevision = currentRevision;
    throw err;
  }

  const existingRows = (await exec(
    `SELECT id, scope, instrument_id::text AS instrument_id, event_kind, minimum_level, effective_at
       FROM public.security_event_subscriptions
      WHERE subject_id = $1::uuid`,
    [subjectId]
  )).rows;

  const keyOf = r => `${r.scope}|${r.instrumentId || ''}|${r.eventKind}`;
  const existingByKey = new Map(existingRows.map(r => [
    `${r.scope}|${r.instrument_id || ''}|${r.event_kind}`,
    r,
  ]));
  const nextKeys = new Set();

  for (const rule of rules) {
    const key = keyOf(rule);
    nextKeys.add(key);
    const prev = existingByKey.get(key);
    if (prev) {
      if (prev.minimum_level !== rule.minimumLevel) {
        await exec(
          `UPDATE public.security_event_subscriptions
              SET minimum_level = $2,
                  rule_version = rule_version + 1,
                  updated_at = now()
            WHERE id = $1`,
          [prev.id, rule.minimumLevel]
        );
      }
    } else {
      await exec(
        `INSERT INTO public.security_event_subscriptions
           (subject_id, scope, instrument_id, event_kind, minimum_level, rule_version, effective_at, updated_at)
         VALUES ($1::uuid, $2, $3::bigint, $4, $5, 1, now(), now())`,
        [subjectId, rule.scope, rule.instrumentId || null, rule.eventKind, rule.minimumLevel]
      );
    }
  }

  for (const [key, prev] of existingByKey.entries()) {
    if (!nextKeys.has(key)) {
      await exec(`DELETE FROM public.security_event_subscriptions WHERE id = $1`, [prev.id]);
    }
  }

  const nextRevision = currentRevision + 1;
  await exec(
    `UPDATE public.notification_preferences
        SET subscription_revision = $2,
            updated_at = now()
      WHERE subject_id = $1::uuid`,
    [subjectId, nextRevision]
  );

  return readSubscriptions(subjectId, tx);
}

/**
 * 合并全部符合条件的活跃主体（单证券 / 正持仓 / 自选），按 subject_id 去重，
 * 同一用户多账户持仓与自选同时命中只返回一个收件主体。
 */
async function resolveSubscribedSubjectsForEvent({ instrumentId, eventKind, level = 'normal', publishedAt = null }, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(
    `WITH matched AS (
       -- 1) 指定单证券订阅
       SELECT s.subject_id, s.effective_at
         FROM public.security_event_subscriptions s
        WHERE s.scope = 'instrument'
          AND s.instrument_id = $1::bigint
          AND s.event_kind = $2
          AND (s.minimum_level = 'normal' OR $3 = 'important')
       UNION ALL
       -- 2) 正持仓订阅（跨该用户所有券商账户合并）
       SELECT s.subject_id, s.effective_at
         FROM public.security_event_subscriptions s
         JOIN public.users u ON u.subject_id = s.subject_id AND u.status = 'active'
        WHERE s.scope = 'holdings'
          AND s.event_kind = $2
          AND (s.minimum_level = 'normal' OR $3 = 'important')
          AND EXISTS (
            SELECT 1 FROM public.positions p
             WHERE p.username = u.username
               AND p.instrument_id = $1::bigint
               AND p.quantity > 0
          )
       UNION ALL
       -- 3) 自选证券订阅
       SELECT s.subject_id, s.effective_at
         FROM public.security_event_subscriptions s
         JOIN public.users u ON u.subject_id = s.subject_id AND u.status = 'active'
         JOIN core.instruments ci ON ci.instrument_id = $1::bigint
        WHERE s.scope = 'watchlist'
          AND s.event_kind = $2
          AND (s.minimum_level = 'normal' OR $3 = 'important')
          AND EXISTS (
            SELECT 1 FROM public.stock_watchlist w
             WHERE w.username = u.username
               AND (
                 w.ts_code = ci.canonical_code
                 OR w.ts_code = split_part(ci.canonical_code, '.', 1)
               )
          )
     )
     SELECT DISTINCT u.subject_id::text AS subject_id, u.username
       FROM matched m
       JOIN public.users u ON u.subject_id = m.subject_id
      WHERE u.status = 'active'
        AND ($4::timestamptz IS NULL OR m.effective_at <= $4::timestamptz)
      ORDER BY u.subject_id::text ASC`,
    [String(instrumentId), eventKind, level, publishedAt]
  );
  return rows;
}

async function insertSecurityEventNotification({ dedupeKey, title, body, targetId, payload, recipients }, tx) {
  const exec = executorOf(tx);
  const inserted = await exec(
    `INSERT INTO public.notifications
       (type, title, body, target_kind, target_id, dedupe_key, payload, schema_version)
     VALUES ('security_event', $1, $2, 'security', $3, $4, $5::jsonb, 1)
     ON CONFLICT (dedupe_key) DO NOTHING
     RETURNING id::text AS id`,
    [title, body, targetId, dedupeKey, JSON.stringify(payload || {})]
  );
  let notificationId = inserted.rows[0] ? inserted.rows[0].id : null;
  if (!notificationId) {
    const existing = await exec(
      `SELECT id::text AS id FROM public.notifications WHERE dedupe_key = $1`,
      [dedupeKey]
    );
    notificationId = existing.rows[0] ? existing.rows[0].id : null;
  }
  if (!notificationId) return { notificationId: null, insertedRecipients: 0 };

  let insertedRecipients = 0;
  for (const r of (recipients || [])) {
    const slotKey = `subject:${r.subject_id}`.slice(0, 80);
    const res = await exec(
      `INSERT INTO public.notification_recipients
         (notification_id, recipient_slot_key, recipient_username, recipient_identity, recipient_subject_id, status, delivered_at)
       VALUES ($1::bigint, $2, $3, $4::text, $5::uuid, 'delivered', now())
       ON CONFLICT (notification_id, recipient_slot_key) DO NOTHING`,
      [notificationId, slotKey, r.username, r.subject_id, r.subject_id]
    );
    insertedRecipients += Number(res.rowCount || 0);
  }
  return { notificationId, insertedRecipients };
}

module.exports = {
  readSubscriptions,
  resolveInstrumentsByIds,
  replaceSubscriptions,
  resolveSubscribedSubjectsForEvent,
  insertSecurityEventNotification,
};

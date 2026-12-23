// 自选与持仓证券事件订阅服务（Item 22）
// 仅产生站内通知，复用 notifications / notification_recipients 唯一去重键与事务收口。
'use strict';

const crypto = require('crypto');
const { withTransaction } = require('../db/transaction');
const repo = require('../repositories/securityEventSubscriptionRepository');

const ALLOWED_SCOPES = new Set(['holdings', 'watchlist', 'instrument']);
const ALLOWED_EVENT_KINDS = new Set(['announcement', 'dividend', 'bond_date', 'ipo_listing']);
const ALLOWED_LEVELS = new Set(['normal', 'important']);
const MAX_RULES_PER_SUBJECT = 200;

function createError(status, message, code = null, extra = null) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

async function read(subjectId) {
  if (!subjectId) throw createError(401, '缺少有效登录主体');
  return repo.readSubscriptions(subjectId);
}

async function save(subjectId, body = {}) {
  if (!subjectId) throw createError(401, '缺少有效登录主体');
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw createError(400, '请求体格式错误');
  }
  if (!Object.prototype.hasOwnProperty.call(body, 'expectedRevision')) {
    throw createError(400, '必须提供 expectedRevision');
  }
  const expectedRevision = Number(body.expectedRevision);
  if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
    throw createError(400, 'expectedRevision 必须为非负整数');
  }
  if (!Array.isArray(body.rules)) {
    throw createError(400, '必须提供完整 rules 数组（清空请显式传空数组 []）');
  }
  if (body.rules.length > MAX_RULES_PER_SUBJECT) {
    throw createError(400, `订阅规则数量超过上限（最多 ${MAX_RULES_PER_SUBJECT} 条）`);
  }

  const normalized = [];
  const seenKeys = new Set();
  const instrumentIds = [];

  for (const raw of body.rules) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw createError(400, '订阅规则项格式错误');
    }
    const scope = String(raw.scope || '').trim();
    const eventKind = String(raw.eventKind || '').trim();
    const minimumLevel = String(raw.minimumLevel || 'normal').trim();
    if (!ALLOWED_SCOPES.has(scope)) {
      throw createError(400, `不支持的订阅范围：${scope}`);
    }
    if (!ALLOWED_EVENT_KINDS.has(eventKind)) {
      throw createError(400, `不支持的事件类型：${eventKind}`);
    }
    if (!ALLOWED_LEVELS.has(minimumLevel)) {
      throw createError(400, `不支持的重要程度：${minimumLevel}`);
    }
    let instrumentId = null;
    if (scope === 'instrument') {
      const idStr = raw.instrumentId != null ? String(raw.instrumentId).trim() : '';
      if (!/^\d+$/.test(idStr)) {
        throw createError(400, '单证券订阅必须提供有效的 instrumentId');
      }
      instrumentId = idStr;
      instrumentIds.push(idStr);
    } else if (raw.instrumentId !== undefined && raw.instrumentId !== null && raw.instrumentId !== '') {
      throw createError(400, `范围 ${scope} 不允许携带 instrumentId`);
    }

    const dedupeKey = `${scope}|${instrumentId || ''}|${eventKind}`;
    if (seenKeys.has(dedupeKey)) {
      throw createError(400, '提交的规则集中包含重复条目');
    }
    seenKeys.add(dedupeKey);
    normalized.push({ scope, instrumentId, eventKind, minimumLevel });
  }

  return withTransaction(async tx => {
    if (instrumentIds.length) {
      const found = await repo.resolveInstrumentsByIds(instrumentIds, tx);
      const foundSet = new Set(found.map(r => String(r.instrument_id)));
      const missing = instrumentIds.filter(id => !foundSet.has(id));
      if (missing.length) {
        throw createError(400, `证券不存在：${missing[0]}`);
      }
    }
    return repo.replaceSubscriptions({ subjectId, expectedRevision, rules: normalized }, tx);
  });
}

function buildSecurityEventDedupeKey({ instrumentId, eventKind, sourceEventId, revision = 1 }) {
  const raw = `sec_evt:${instrumentId}:${eventKind}:${sourceEventId}:r${revision}`;
  if (raw.length <= 180) return raw;
  const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 48);
  return `sec_evt:h:${hash}`;
}

/**
 * 投递证券事件站内通知：合并全部匹配主体并按唯一键同事务写入，
 * 同一用户多账户持仓 + 自选同时命中只收一条，重试幂等不重复。
 */
async function dispatchSecurityEvent({
  instrumentId,
  canonicalCode,
  securityName = '',
  eventKind,
  level = 'normal',
  sourceEventId,
  revision = 1,
  title,
  summary = '',
  publishedAt = null,
}) {
  if (!instrumentId || !canonicalCode || !sourceEventId) {
    throw createError(400, '证券事件缺少必要标识（instrumentId / canonicalCode / sourceEventId）');
  }
  if (!ALLOWED_EVENT_KINDS.has(eventKind)) {
    throw createError(400, `不支持的事件类型：${eventKind}`);
  }
  if (!ALLOWED_LEVELS.has(level)) {
    throw createError(400, `不支持的重要程度：${level}`);
  }
  const safeTitle = String(title || `${securityName || canonicalCode} 新事件`).trim().slice(0, 120);
  const safeBody = String(summary || '').trim().slice(0, 1800);
  const dedupeKey = buildSecurityEventDedupeKey({ instrumentId, eventKind, sourceEventId, revision });

  return withTransaction(async tx => {
    const recipients = await repo.resolveSubscribedSubjectsForEvent({
      instrumentId,
      eventKind,
      level,
      publishedAt,
    }, tx);
    if (!recipients.length) {
      return { ok: true, dedupeKey, matchedCount: 0, insertedRecipients: 0, notificationId: null };
    }
    const result = await repo.insertSecurityEventNotification({
      dedupeKey,
      title: safeTitle,
      body: safeBody,
      targetId: String(canonicalCode),
      payload: {
        instrumentId: String(instrumentId),
        canonicalCode: String(canonicalCode),
        securityName: String(securityName || ''),
        eventKind,
        level,
        sourceEventId: String(sourceEventId),
        revision: Number(revision) || 1,
      },
      recipients,
    }, tx);
    return {
      ok: true,
      dedupeKey,
      matchedCount: recipients.length,
      insertedRecipients: result.insertedRecipients,
      notificationId: result.notificationId,
    };
  });
}

module.exports = {
  ALLOWED_SCOPES,
  ALLOWED_EVENT_KINDS,
  ALLOWED_LEVELS,
  read,
  save,
  buildSecurityEventDedupeKey,
  dispatchSecurityEvent,
};

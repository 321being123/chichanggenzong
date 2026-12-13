// ========== 文章评论（发表/删除）与评论通知编排（2026-11-15） ==========
// 契约：docs/意见反馈与版本发布闭环研发方案_20261023.md 第 14.13 节。
// 纪律：评论、@ 关系、提醒设置读取、通知与收件记录、请求幂等必须落在同一个 client 事务内；
// 通知写失败整条评论回滚。删除评论/文章时，失效通知与删除必须同事务，且先失效后删除。
const crypto = require('crypto');
const { pool } = require('../db');
const txControl = require('../repositories/transactionControl');
const knowledgeRepository = require('../repositories/knowledgeRepository');
const knowledgeAttachmentRepository = require('../repositories/knowledgeAttachmentRepository');
const { MdMedia: mdMedia } = require('../../public/vendor/cunzaimarkdown/core.cjs');
const store = require('../db/notifications');
const notificationService = require('./notificationService');

const MAX_MENTIONS = 10;
const MENTION_RESULT_LIMIT = 8;
const INVALIDATED_REASON = '内容已不可用';

// code 供前端判断错误的性质（例如「同编号已处理」不能当成「明确没提交」），
// 不改变 HTTP 语义与既有 error 文案。
function createError(status, message, code, extra) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  if (extra && typeof extra === 'object') Object.assign(err, extra);
  return err;
}

// 请求摘要：同请求标识只允许同内容重放；内容变了必须 409，不能静默换成另一条评论
function hashRequest(payload) {
  return crypto.createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex');
}

// 规范化并校验 @ 选择：区间必须落在正文内、文本与所选身份一致、互不重叠、同一主体只算一次。
// 不信任客户端昵称或用户名——发送人身份与正文之外的账号信息一律在事务内按主体复核。
function normalizeMentions(raw, content) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw createError(400, '@ 选择格式不正确');
  if (raw.length > MAX_MENTIONS) throw createError(400, '一条评论最多提到 ' + MAX_MENTIONS + ' 个人');
  const seen = new Set();
  const items = raw.map(function (m) {
    if (!m || typeof m !== 'object') throw createError(400, '@ 选择格式不正确');
    const subjectId = String(m.subjectId || '').trim();
    const text = typeof m.text === 'string' ? m.text : '';
    const start = Number(m.start);
    const end = Number(m.end);
    if (!/^[0-9a-fA-F-]{36}$/.test(subjectId)) throw createError(400, '@ 选择的账号无效，请重新选择');
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > content.length) {
      throw createError(400, '@ 选择的位置无效，请重新选择');
    }
    if (content.slice(start, end) !== text || !text) {
      throw createError(400, '正文与所选 @ 用户不一致，请重新选择');
    }
    if (seen.has(subjectId)) throw createError(400, '同一条评论不能重复提到同一个人');
    seen.add(subjectId);
    return { subjectId: subjectId, text: text, start: start, end: end };
  });
  items.sort(function (a, b) { return a.start - b.start; });
  for (let i = 1; i < items.length; i++) {
    if (items[i].start < items[i - 1].end) throw createError(400, '@ 选择的位置相互重叠，请重新选择');
  }
  return items;
}

// 事务内复核 @ 目标：必须存在、active、非本人；并用「当前昵称」核对正文里那段文字。
// 只校验正文与区间一致还不够：客户端可以拿别人的 subjectId 配任意文字，
// 因此这里要求该段文字必须正好是所选账号的当前显示名（选择后改名/身份变化一律要求重选）。
async function resolveMentionAccounts(client, mentions, authorSubjectId) {
  if (!mentions.length) return [];
  const accounts = await store.listAccountsBySubjects(client, mentions.map(function (m) { return m.subjectId; }));
  const byId = new Map();
  accounts.forEach(function (a) { byId.set(a.subjectId, a); });
  return mentions.map(function (m) {
    const account = byId.get(m.subjectId);
    if (!account) throw createError(400, '被提到的账号不存在，请重新选择');
    if (account.status !== 'active') throw createError(400, '被提到的账号已不可用，请重新选择');
    if (account.subjectId === authorSubjectId) throw createError(400, '不能提到自己');
    if (m.text !== '@' + account.nickname) {
      throw createError(400, '正文里的 @ 与所选账号的当前昵称不一致，请重新选择');
    }
    return account;
  });
}

// 发表评论：单事务写入评论、@ 关系、请求幂等记录与通知
async function createComment(params) {
  const p = params || {};
  const articleId = parseInt(p.articleId, 10);
  if (!Number.isInteger(articleId) || articleId <= 0) throw createError(404, '文章不存在或未发布');
  const authorUsername = String(p.authorUsername || '');
  if (!authorUsername) throw createError(401, '请先登录');
  const content = String(p.content || '');
  const parentId = p.parentId ? parseInt(p.parentId, 10) : null;
  const clientRequestId = p.clientRequestId ? String(p.clientRequestId).slice(0, 64) : '';
  const mentions = normalizeMentions(p.mentions, content);
  const requestHash = hashRequest({
    articleId: articleId,
    parentId: parentId,
    content: content,
    mentions: mentions.map(function (m) { return m.subjectId; }).sort(),
  });

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    // 发送人身份：会话主体必须与库内当前主体一致（删号后同名重建不得沿用旧会话）
    const author = await store.readAccountByUsername(client, authorUsername);
    if (!author || author.status !== 'active') throw createError(401, '登录状态已失效');
    if (p.authorSubjectId && author.subjectId !== p.authorSubjectId) throw createError(401, '登录状态已失效');

    // 请求编号查重必须在文章状态检查之前：重试时文章可能已被撤回成草稿或被删，
    // 若先判文章状态就会返回 404，而 404 无法区分「上次根本没提交」与「上次已提交、之后文章被撤回」，
    // 前端会据此丢掉请求编号，文章重新发布后再提交就换了新编号，同一条评论被发两次。
    // 这里先按编号取上次结果：找到且评论仍在就直接回放，不看文章当前状态。
    if (clientRequestId) {
      const existing = await store.findCommentRequest(client, author.subjectId, clientRequestId);
      if (existing) {
        if (existing.requestHash !== requestHash) {
          throw createError(409, '同一请求标识不能提交不同内容', 'request_conflict');
        }
        const replay = existing.commentId
          ? await knowledgeRepository.readCommentBrief({ id: existing.commentId }, client)
          : null;
        if (replay) {
          await txControl.commit(client);
          return { comment: replay, reused: true, notified: 0 };
        }
        // 原请求确实处理过，但评论随后被删除（作者/管理员删除，或文章删除的级联）：
        // 这是「已处理 + 已删除」的终态，不能借同编号再发一条——那等于把用户删掉的评论和通知又造回来。
        // 请求记录保留作墓碑（comment_id 被置空），重试一律返回同一结论，由前端如实告知用户。
        throw createError(409, '这条评论已经发表过，之后被删除，不会重复发表', 'request_comment_deleted');
      }
    }

    // 文章共享锁：阻止并发撤回/删除在本次提交前把文章改走
    const article = await knowledgeRepository.lockArticleForComment({ id: articleId }, client);
    if (!article || article.status !== 'published') throw createError(404, '文章不存在或未发布');

    let parent = null;
    let rootId = null;
    if (parentId) {
      parent = await knowledgeRepository.lockCommentParentFull({ id: parentId }, client);
      // 显式父评论不存在、跨文章或并发删除：409 并提示刷新，不再悄悄降为一级评论
      if (!parent || Number(parent.article_id) !== articleId) {
        throw createError(409, '回复的评论已删除或不属于该文章，请刷新后重试');
      }
      rootId = parent.root_id || parent.id;
    }

    const mentionAccounts = await resolveMentionAccounts(client, mentions, author.subjectId);

    // 候选收件人的账号快照在事务内读取：作者/父评论作者删号或停用时跳过对应原因
    const usernames = [article.author_username, parent && parent.author_username].filter(Boolean);
    const accounts = await store.listAccountsByUsernames(client, usernames);
    const byUsername = new Map();
    accounts.forEach(function (a) { byUsername.set(a.username, a); });

    const inserted = await knowledgeRepository.insertComment({
      articleId: articleId,
      parentId: parent ? parent.id : null,
      rootId: rootId,
      nickname: p.nickname || authorUsername,
      content: content,
      ipHash: p.ipHash,
      authorUsername: authorUsername,
    }, client);

    if (clientRequestId) {
      const record = await store.insertCommentRequest(client, {
        subjectId: author.subjectId,
        clientRequestId: clientRequestId,
        requestHash: requestHash,
        commentId: inserted.id,
      });
      // 并发同标识：另一事务已先写入，本次回滚，交由调用方按 409 提示刷新。
      // 这条 409 的含义是「这条请求已经处理过」，不是「明确没提交」——前端必须保留原编号，
      // 否则第三次提交换了新编号，就会在第一条已落库的情况下再发一条。
      if (!record) {
        throw createError(409, '该请求已处理，请刷新后查看', 'request_already_processed');
      }
    }

    const notices = await notificationService.createCommentNotices(client, {
      articleId: articleId,
      articleTitle: article.title || '',
      commentId: inserted.id,
      authorSubjectId: author.subjectId,
      articleAuthorAccount: byUsername.get(article.author_username) || null,
      parentAuthorAccount: parent ? (byUsername.get(parent.author_username) || null) : null,
      mentionAccounts: mentionAccounts,
    });

    await txControl.commit(client);
    return { comment: inserted, reused: false, notified: notices.notified };
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    throw e;
  } finally {
    client.release();
  }
}

// 删除评论（含子树）：先取文章排它锁再收集子树、失效通知、删除。
// 锁顺序与创建评论一致（先文章行）：创建评论持共享锁，删除持排它锁，二者互斥，
// 因此不会出现「子树查询之后又插入一条回复、被级联删除但通知仍有效」。
async function deleteComment(commentId) {
  const id = parseInt(commentId, 10);
  if (!Number.isInteger(id) || id <= 0) throw createError(404, '评论不存在');
  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const brief = await knowledgeRepository.readCommentBrief({ id: id }, client);
    if (!brief) throw createError(404, '评论不存在');
    await knowledgeRepository.lockArticleForWrite({ id: brief.article_id }, client);
    // 取得排它锁后重新收集：此前并发提交的回复此时已可见，不会漏在子树之外
    const ids = await knowledgeRepository.listCommentSubtreeIds({ id: id }, client);
    if (!ids.length) throw createError(404, '评论不存在');
    await store.invalidateCommentNotificationsByComments(client, ids, INVALIDATED_REASON);
    await knowledgeRepository.deleteComment({ id: id }, client);
    await txControl.commit(client);
    return { ok: true, invalidatedComments: ids.length };
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    throw e;
  } finally {
    client.release();
  }
}

// 文章删除：级联删除会带走评论与附件引用，必须先锁定文章与关联附件、失效通知、再删除，
// 删除后把不再被任何文章引用的附件置 orphaned_at = now() 开始 48h 回收倒计时。
async function deleteArticle(articleId) {
  const id = parseInt(articleId, 10);
  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const locked = await knowledgeRepository.lockArticleForWrite({ id: id }, client);
    if (!locked) { await txControl.rollback(client); return { ok: true, missing: true }; }
    const attachedIds = await knowledgeAttachmentRepository.lockArticleAttachmentsForDelete({ articleId: id }, client);
    await store.invalidateCommentNotificationsByArticle(client, id, INVALIDATED_REASON);
    await store.invalidateArticleNotifications(client, id, INVALIDATED_REASON);
    await knowledgeRepository.deleteArticle({ id: id }, client);
    if (attachedIds.length) {
      await knowledgeAttachmentRepository.markOrphanedIfUnreferenced({ attachmentIds: attachedIds }, client);
    }
    await txControl.commit(client);
    return { ok: true };
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    throw e;
  } finally {
    client.release();
  }
}

// 撤回为草稿：同事务失效该文章的评论通知与关注标的新文章通知；重新发布不自动恢复
async function unpublishArticle(articleId) {
  const id = parseInt(articleId, 10);
  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const locked = await knowledgeRepository.lockArticleForWrite({ id: id }, client);
    if (!locked) { await txControl.rollback(client); return { ok: true, missing: true }; }
    await store.invalidateCommentNotificationsByArticle(client, id, INVALIDATED_REASON);
    await store.invalidateArticleNotifications(client, id, INVALIDATED_REASON);
    const updated = await knowledgeRepository.unpublishArticle({ id: id }, client);
    await txControl.commit(client);
    return { ok: true, revision: updated ? updated.revision : locked.revision, updatedAt: updated ? updated.updated_at : locked.updated_at };
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    throw e;
  } finally {
    client.release();
  }
}

// ---------- 文章关联证券 / 套利案件（2026-11-26） ----------
const MAX_ENTITY_LINKS = 10;

// 入参格式：[{ entity_type: 'instrument', code }, { entity_type: 'arbitrage_case', case_id }]
// undefined 表示「不修改关联」；空数组表示清空。
function normalizeEntityLinks(raw) {
  if (raw === undefined) return undefined;
  if (raw === null) return [];
  if (!Array.isArray(raw)) throw createError(400, '关联标的格式不正确');
  if (raw.length > MAX_ENTITY_LINKS) throw createError(400, '一篇文章最多关联 ' + MAX_ENTITY_LINKS + ' 个标的');
  const codes = [];
  const caseIds = [];
  raw.forEach(function (item) {
    if (!item || typeof item !== 'object') throw createError(400, '关联标的格式不正确');
    const type = item.entity_type || item.entityType;
    if (type === 'instrument') {
      const code = String(item.code || '').trim().toUpperCase();
      if (!/^[0-9A-Z]{4,8}\.(SH|SZ|BJ|HK)$/.test(code)) throw createError(400, '关联证券代码无效：' + (item.code || ''));
      if (codes.indexOf(code) < 0) codes.push(code);
    } else if (type === 'arbitrage_case') {
      const caseId = String(item.case_id || item.caseId || '');
      if (!/^[1-9]\d{0,17}$/.test(caseId)) throw createError(400, '关联套利案件编号无效');
      if (caseIds.indexOf(caseId) < 0) caseIds.push(caseId);
    } else {
      throw createError(400, '关联标的类型不支持');
    }
  });
  return { codes: codes, caseIds: caseIds };
}

async function resolveLinks(client, normalized) {
  const resolved = await knowledgeRepository.resolveEntityLinkTargets({
    instrumentCodes: normalized.codes, arbitrageCaseIds: normalized.caseIds,
  }, client);
  if (resolved.instruments.length !== normalized.codes.length) throw createError(400, '关联证券不存在或不支持');
  if (resolved.cases.length !== normalized.caseIds.length) throw createError(400, '关联套利案件不存在或尚未审核');
  return resolved.instruments.map(function (i) {
    return { entityType: 'instrument', instrumentId: i.instrument_id, companyId: i.company_id, label: i.name || i.canonical_code };
  }).concat(resolved.cases.map(function (c) {
    return { entityType: 'arbitrage_case', arbitrageCaseId: c.case_id, instrumentId: c.instrument_id, companyId: c.company_id, label: '' };
  }));
}

// 首次进入已发布状态时通知关注者（同事务；通知失败整体回滚）。
// 首次语义由 articles.watcher_notified_at 锁定：只有该字段为空才投递，并在同一事务内写 now()。
// 撤回后再发布（含撤回期间新增关注者）与已发布后编辑追加新标的都不再补发。
async function notifyWatchersOnPublish(client, articleId) {
  const article = await knowledgeRepository.readArticleById({ id: articleId }, client);
  if (!article || article.status !== 'published') return { notified: 0 };
  if (article.watcher_notified_at) return { notified: 0, alreadyNotified: true };
  const targets = await knowledgeRepository.listNotifyTargetsForArticle({ articleId: articleId }, client);
  if (!targets.length) {
    // 没有关联标的也要占用首次水位，避免之后追加标的时被当成首次发布补发
    await knowledgeRepository.markArticleWatcherNotified({ articleId: articleId }, client);
    return { notified: 0 };
  }
  const author = article.author_username ? await store.readAccountByUsername(client, article.author_username) : null;
  const claimed = await knowledgeRepository.markArticleWatcherNotified({ articleId: articleId }, client);
  if (!claimed) return { notified: 0, alreadyNotified: true };
  return notificationService.createArticlePublishedNotices(client, {
    articleId: articleId,
    articleTitle: article.title || '',
    authorSubjectId: author ? author.subjectId : null,
    instrumentIds: targets.map(function (t) { return t.instrument_id; }),
    canonicalCodes: targets.map(function (t) { return t.code; }),
  });
}

// 新建文章（含关联、受控附件引用与事务级请求幂等墓碑）：文章、关联、附件、首发通知同事务
async function createArticle(params) {
  const p = params || {};
  const normalized = normalizeEntityLinks(p.entityLinks);
  const clientRequestId = p.clientRequestId ? String(p.clientRequestId).trim().slice(0, 64) : '';
  const requestHash = hashRequest({
    title: String(p.title || ''),
    content: String(p.content || ''),
    categoryId: p.categoryId || null,
    status: p.status === 'published' ? 'published' : 'draft',
    articleKind: p.articleKind === 'research' ? 'research' : 'note',
    entityLinks: normalized ? {
      codes: (normalized.codes || []).slice().sort(),
      caseIds: (normalized.caseIds || []).slice().sort(),
    } : [],
  });

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    let authorSubjectId = p.authorSubjectId ? String(p.authorSubjectId).trim().toLowerCase() : null;
    if (p.authorUsername) {
      const author = await store.readAccountByUsername(client, p.authorUsername);
      if (!author || author.status !== 'active') throw createError(401, '登录状态已失效');
      if (authorSubjectId && author.subjectId.toLowerCase() !== authorSubjectId) {
        throw createError(401, '登录状态已失效');
      }
      authorSubjectId = author.subjectId;
    }

    if (clientRequestId && authorSubjectId) {
      await knowledgeRepository.lockArticleCreateRequestKey({
        subjectId: authorSubjectId,
        clientRequestId: clientRequestId,
      }, client);
      const existingReq = await knowledgeRepository.findArticleCreateRequest({
        subjectId: authorSubjectId,
        clientRequestId: clientRequestId,
      }, client);
      if (existingReq) {
        if (!existingReq.article_id) {
          throw createError(409, '该文章创建后已被删除，不会重复创建', 'REQUEST_ARTICLE_DELETED');
        }
        const replay = await knowledgeRepository.readArticleCreateReplay({ id: existingReq.article_id }, client);
        if (!replay) {
          throw createError(409, '该文章创建后已被删除，不会重复创建', 'REQUEST_ARTICLE_DELETED');
        }
        if (String(existingReq.request_hash || '').trim() === requestHash) {
          await txControl.commit(client);
          return {
            id: replay.id,
            shareToken: replay.share_token,
            status: replay.status,
            revision: replay.revision,
            updatedAt: replay.updated_at,
            reused: true,
            notified: 0,
          };
        }
        throw createError(409, '文稿已创建，正在同步后续增量修改', 'CREATE_REQUEST_ALREADY_COMMITTED', {
          extra: {
            id: replay.id,
            share_token: replay.share_token,
            status: replay.status,
            revision: replay.revision,
          },
        });
      }
    }

    const links = normalized ? await resolveLinks(client, normalized) : [];
    const created = await knowledgeRepository.insertArticle(Object.assign({}, p, { authorSubjectId: authorSubjectId }), client);
    if (links.length) await knowledgeRepository.replaceArticleEntityLinks({ articleId: created.id, links: links }, client);

    const attachmentIds = mdMedia.extractAttachmentIdsFromMarkdown(p.content || '');
    if (attachmentIds.length) {
      await knowledgeAttachmentRepository.syncArticleAttachments({
        articleId: created.id,
        actorSubjectId: authorSubjectId,
        nextAttachmentIds: attachmentIds,
      }, client);
    }

    if (clientRequestId && authorSubjectId) {
      await knowledgeRepository.insertArticleCreateRequest({
        subjectId: authorSubjectId,
        clientRequestId: clientRequestId,
        requestHash: requestHash,
        articleId: created.id,
      }, client);
    }

    let notified = 0;
    if (p.status === 'published') {
      notified = (await notifyWatchersOnPublish(client, created.id)).notified;
    }
    await txControl.commit(client);
    return {
      id: created.id,
      shareToken: created.share_token || p.shareToken,
      status: created.status || p.status,
      revision: created.revision || 1,
      updatedAt: created.updated_at || null,
      reused: false,
      notified: notified,
    };
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    throw e;
  } finally {
    client.release();
  }
}

// 发布（草稿 → 已发布）：首次进入已发布才通知；已发布文章重复点发布不再通知
async function publishArticle(params) {
  const p = params || {};
  const id = parseInt(p.id, 10);
  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const locked = await knowledgeRepository.lockArticleForWrite({ id: id }, client);
    if (!locked) { await txControl.rollback(client); return { ok: false, missing: true }; }
    const pub = await knowledgeRepository.publishArticle({ token: p.token, id: id }, client);
    let notified = 0;
    if (locked.status !== 'published') notified = (await notifyWatchersOnPublish(client, id)).notified;
    await txControl.commit(client);
    return { ok: true, notified: notified, revision: pub ? pub.revision : locked.revision, updatedAt: pub ? pub.updated_at : locked.updated_at };
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    throw e;
  } finally {
    client.release();
  }
}

// 编辑文章：排它锁校验 expectedRevision 乐观锁、同事务同步附件引用与关联标的、
// 状态改为草稿时失效通知、草稿首次发布时通知关注者。
async function updateArticle(params) {
  const p = params || {};
  const normalized = normalizeEntityLinks(p.entityLinks);
  const hasExpectedRevision = p.expectedRevision !== undefined && p.expectedRevision !== null && p.expectedRevision !== '';
  const expectedRevision = hasExpectedRevision ? parseInt(p.expectedRevision, 10) : null;
  if (hasExpectedRevision && (!Number.isInteger(expectedRevision) || expectedRevision <= 0)) {
    throw createError(400, '文章版本参数 expected_revision 无效');
  }

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const locked = await knowledgeRepository.lockArticleForWrite({ id: p.id }, client);
    if (!locked) { await txControl.rollback(client); return { ok: true, missing: true }; }

    if (hasExpectedRevision && Number(locked.revision) !== expectedRevision) {
      throw createError(409, '该文章已在其他窗口更新，已为你保留当前本地文稿，请核对后再保存', 'ARTICLE_REVISION_CONFLICT', {
        extra: {
          current_revision: Number(locked.revision),
          server_updated_at: locked.updated_at || null,
        },
      });
    }

    if (p.status === 'draft') {
      await store.invalidateCommentNotificationsByArticle(client, p.id, INVALIDATED_REASON);
      await store.invalidateArticleNotifications(client, p.id, INVALIDATED_REASON);
    }
    let links = null;
    if (normalized) {
      links = await resolveLinks(client, normalized);
      await knowledgeRepository.replaceArticleEntityLinks({ articleId: p.id, links: links }, client);
    }
    const updated = await knowledgeRepository.updateArticle(p, client);

    if (p.content != null) {
      let actorSubjectId = p.actorSubjectId ? String(p.actorSubjectId).trim().toLowerCase() : null;
      if (!actorSubjectId && locked.author_subject_id) actorSubjectId = locked.author_subject_id;
      const nextAttachmentIds = mdMedia.extractAttachmentIdsFromMarkdown(p.content);
      await knowledgeAttachmentRepository.syncArticleAttachments({
        articleId: p.id,
        actorSubjectId: actorSubjectId,
        nextAttachmentIds: nextAttachmentIds,
      }, client);
    }

    let notified = 0;
    if (p.status === 'published' && locked.status !== 'published') {
      notified = (await notifyWatchersOnPublish(client, p.id)).notified;
    }
    await txControl.commit(client);
    return {
      ok: true,
      notified: notified,
      revision: updated ? updated.revision : (Number(locked.revision) + 1),
      updatedAt: updated ? updated.updated_at : null,
    };
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    throw e;
  } finally {
    client.release();
  }
}

// 开放接口幂等 Upsert：在单事务 + (source_system, external_id) 咨询锁内判断新建或原地更新，
// 同步维护 article_entity_links、受控附件引用、article_external_links 与首次发布通知水位。
async function upsertExternalArticle(params) {
  const p = params || {};
  const normalized = normalizeEntityLinks(p.entityLinks);
  const sourceSystem = String(p.sourceSystem || '').trim();
  const externalId = String(p.externalId || '').trim();
  if (!sourceSystem || !externalId) {
    throw createError(400, '缺少外部来源标识');
  }

  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const author = await store.readAccountByUsername(client, p.authorUsername);
    if (!author || author.status !== 'active') {
      throw createError(401, '账号状态异常或已失效');
    }
    const authorSubjectId = author.subjectId;
    if (p.authorSubjectId && authorSubjectId.toLowerCase() !== String(p.authorSubjectId).trim().toLowerCase()) {
      throw createError(401, '账号主体已变更，密钥失效');
    }

    await knowledgeRepository.lockExternalArticleLinkKey({ sourceSystem, externalId }, client);
    const existing = await knowledgeRepository.findExternalArticleLink({ sourceSystem, externalId }, client);

    if (!existing) {
      const targetStatus = p.statusExplicit ? p.status : 'draft';
      if (typeof p.assertCanCreate === 'function') {
        p.assertCanCreate({ articleKind: p.articleKind, targetStatus });
      }
      const links = normalized ? await resolveLinks(client, normalized) : [];
      const created = await knowledgeRepository.insertArticle({
        title: p.title,
        content: p.content,
        htmlContent: null,
        summary: p.summary,
        categoryId: p.categoryId,
        status: targetStatus,
        shareToken: p.shareToken,
        authorUsername: p.authorUsername,
        authorSubjectId,
        articleKind: p.articleKind,
      }, client);

      if (links.length) {
        await knowledgeRepository.replaceArticleEntityLinks({ articleId: created.id, links }, client);
      }

      const attachmentIds = mdMedia.extractAttachmentIdsFromMarkdown(p.content || '');
      if (attachmentIds.length) {
        await knowledgeAttachmentRepository.syncArticleAttachments({
          articleId: created.id,
          actorSubjectId: authorSubjectId,
          nextAttachmentIds: attachmentIds,
        }, client);
      }

      await knowledgeRepository.upsertExternalArticleLink({
        articleId: created.id,
        ownerSubjectId: authorSubjectId,
        sourceSystem,
        externalId,
        externalUrl: p.externalUrl || null,
        contentSha256: p.contentSha256 || null,
      }, client);

      let notified = 0;
      if (targetStatus === 'published') {
        notified = (await notifyWatchersOnPublish(client, created.id)).notified;
      }
      const entityLinks = await knowledgeRepository.listEntityLinksForArticles({ articleIds: [created.id] }, client);
      await txControl.commit(client);
      return {
        action: 'created',
        id: created.id,
        shareToken: created.share_token || p.shareToken,
        status: created.status || targetStatus,
        articleKind: p.articleKind,
        revision: Number(created.revision || 1),
        updatedAt: created.updated_at || null,
        notified,
        entityLinks,
      };
    }

    // 原地更新既有外部映射文章：严格校验不可复用主体归属
    const ownerSubj = String(existing.owner_subject_id || '').trim().toLowerCase();
    const articleSubj = String(existing.author_subject_id || '').trim().toLowerCase();
    const curSubj = authorSubjectId.toLowerCase();
    if (ownerSubj !== curSubj || (articleSubj && articleSubj !== curSubj) || existing.author_username !== p.authorUsername) {
      throw createError(403, '无权更新该外部标识对应的文章（归属主体不匹配）', 'ARTICLE_OWNER_MISMATCH');
    }

    const locked = await knowledgeRepository.lockArticleForWrite({ id: existing.article_id }, client);
    if (!locked) {
      throw createError(404, '关联文章不存在');
    }

    const currentStatus = locked.status;
    const nextStatus = p.statusExplicit ? p.status : currentStatus;
    if (nextStatus === 'draft' && currentStatus === 'published') {
      throw createError(403, '已发布文章不能通过更新接口退回草稿，请在站内使用撤回入口', 'CANNOT_DOWNGRADE_PUBLISHED');
    }

    const existingKind = existing.article_kind === 'research' ? 'research' : 'note';
    if (typeof p.assertCanUpdate === 'function') {
      p.assertCanUpdate({ articleKind: existingKind, currentStatus, nextStatus });
    }

    if (p.expectedRevision !== undefined && p.expectedRevision !== null) {
      const expectedRev = Number(p.expectedRevision);
      if (Number(locked.revision) !== expectedRev) {
        throw createError(409, '该文章已在其他窗口更新，请核对最新版本后再同步', 'ARTICLE_REVISION_CONFLICT', {
          extra: {
            id: existing.article_id,
            current_revision: Number(locked.revision),
            server_updated_at: locked.updated_at || null,
          },
        });
      }
    }

    if (normalized) {
      const links = await resolveLinks(client, normalized);
      await knowledgeRepository.replaceArticleEntityLinks({ articleId: existing.article_id, links }, client);
    }

    const setPublishedNow = nextStatus === 'published' && !existing.published_at;
    const updated = await knowledgeRepository.updateArticle({
      id: existing.article_id,
      title: p.title,
      content: p.content,
      summary: p.summary,
      hasCategoryId: p.hasCategoryId,
      categoryId: p.categoryId,
      status: nextStatus,
      setPublishedNow,
    }, client);

    const nextAttachmentIds = mdMedia.extractAttachmentIdsFromMarkdown(p.content || '');
    await knowledgeAttachmentRepository.syncArticleAttachments({
      articleId: existing.article_id,
      actorSubjectId: authorSubjectId,
      nextAttachmentIds,
    }, client);

    await knowledgeRepository.upsertExternalArticleLink({
      articleId: existing.article_id,
      ownerSubjectId: authorSubjectId,
      sourceSystem,
      externalId,
      externalUrl: p.externalUrl || null,
      contentSha256: p.contentSha256 || null,
    }, client);

    let notified = 0;
    if (nextStatus === 'published' && currentStatus !== 'published') {
      notified = (await notifyWatchersOnPublish(client, existing.article_id)).notified;
    }

    const entityLinks = await knowledgeRepository.listEntityLinksForArticles({ articleIds: [existing.article_id] }, client);
    await txControl.commit(client);
    return {
      action: 'updated',
      id: existing.article_id,
      shareToken: existing.share_token || null,
      status: nextStatus,
      articleKind: existingKind,
      revision: updated ? Number(updated.revision) : (Number(locked.revision) + 1),
      updatedAt: updated ? updated.updated_at : null,
      notified,
      entityLinks,
    };
  } catch (e) {
    await txControl.rollback(client).catch(function () {});
    throw e;
  } finally {
    client.release();
  }
}

// @ 候选：只返回 active 账号必要标识与显示名，限定数量，LIKE 通配符按字面转义
async function listMentionCandidates(keyword) {
  const q = String(keyword || '').trim();
  if (!q) throw createError(400, '请输入要搜索的昵称或用户名');
  if (q.length > 50) throw createError(400, '搜索内容过长');
  const escaped = q.replace(/[\\%_]/g, function (ch) { return '\\' + ch; });
  return store.listMentionCandidates(pool, '%' + escaped + '%', MENTION_RESULT_LIMIT);
}

module.exports = {
  MAX_MENTIONS, MENTION_RESULT_LIMIT, INVALIDATED_REASON,
  createError, hashRequest, normalizeMentions,
  createComment, deleteComment, deleteArticle, unpublishArticle, updateArticle,
  MAX_ENTITY_LINKS, normalizeEntityLinks, createArticle, publishArticle, upsertExternalArticle,
  listMentionCandidates,
};

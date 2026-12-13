// ========== 统一站内通知服务（2026-10-25） ==========
// 契约：docs/意见反馈与版本发布闭环研发方案_20261023.md 第十四节。
// 职责：通知内容生成/失效、本人收件箱读写。
// 关键纪律：反馈完成通知只能在 feedbackRelease.applyOne 的逐项业务 client 事务内生成，
// 失效只能在 rollbackOne / feedbackService 原事务 client 内写入；本文件所有写函数都接收调用方 client，
// 禁止自行 pool.connect() 另开事务提交（否则会出现「反馈已回滚但通知仍有效」）。
const store = require('../db/notifications');
const repository = require('../repositories/notificationServiceRepository.js');

const CATEGORIES = ['all', 'feedback', 'system', 'comment', 'article', 'security_event'];
const PAGE_LIMIT_DEFAULT = 20;
const PAGE_LIMIT_MAX = 50;
// 反馈完成通知的唯一收件槽位：作者删号也保留一行，不能改投同名新账号
const FEEDBACK_AUTHOR_SLOT = 'feedback_author';
// 评论通知：每个收件人一条通知，槽位固定（一条通知只有一个收件人）
const COMMENT_RECIPIENT_SLOT = 'comment_recipient';
// 关注标的新文章通知：每个收件人一条通知，槽位固定
const ARTICLE_WATCHER_SLOT = 'article_watcher';
// 单篇文章最多通知的关注者数量（防止热门标的一次写入过多行拖长事务）
const ARTICLE_WATCHER_MAX = 500;
const SYSTEM_TITLE_MAX = 100;
const SYSTEM_BODY_MAX = 2000;
// 评论通知的原因与展示优先级：@ ＞ 回复 ＞ 文章评论
const COMMENT_REASONS = ['comment_mention', 'comment_reply', 'article_comment'];
const COMMENT_TITLES = {
  comment_mention: '有人在评论中提到了你',
  comment_reply: '有人回复了你的评论',
  article_comment: '你的文章收到了新评论',
};

function createError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function clampLimit(value) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n) || n <= 0) return PAGE_LIMIT_DEFAULT;
  return Math.min(n, PAGE_LIMIT_MAX);
}

function cleanText(value, max) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max);
}

function normalizeCategory(value) {
  const v = String(value || '').trim();
  return CATEGORIES.indexOf(v) >= 0 ? v : 'all';
}

// 目标由服务端注册表生成，拒绝任意 URL；前端只按 kind 决定渲染方式
function buildTarget(row) {
  if (row.targetKind === 'feedback' && row.feedbackId) {
    return {
      kind: 'feedback',
      feedbackId: row.feedbackId,
      path: '/?main=feedback&sub=mine&feedback=' + encodeURIComponent(row.feedbackId),
    };
  }
  // 评论：站内地址只能由这里的注册表拼出，文章与评论编号来自服务端写入的目标字段。
  // 附带通知编号：真正的目标（文章与评论）加载成功后才由页面回标已读，失败保持未读。
  if (row.targetKind === 'article_comment' && row.targetId) {
    return {
      kind: 'article_comment',
      articleId: row.targetArticleId || '',
      commentId: row.targetId,
      notificationId: row.notificationId,
      path: '/?main=knowledge&article=' + encodeURIComponent(row.targetArticleId || '')
        + '&comment=' + encodeURIComponent(row.targetId)
        + '&notification=' + encodeURIComponent(row.notificationId),
    };
  }
  if (row.targetKind === 'article' && row.targetId) {
    return {
      kind: 'article',
      articleId: row.targetId,
      notificationId: row.notificationId,
      path: '/?main=knowledge&article=' + encodeURIComponent(row.targetId)
        + '&notification=' + encodeURIComponent(row.notificationId),
    };
  }
  if (row.targetKind === 'security' && row.targetId) {
    return {
      kind: 'security',
      code: row.targetId,
      notificationId: row.notificationId,
      path: '/?main=stock-analysis&code=' + encodeURIComponent(row.targetId)
        + '&notification=' + encodeURIComponent(row.notificationId),
    };
  }
  if (row.targetKind === 'holdings_review_report' && row.targetId) {
    return {
      kind: 'holdings_review_report',
      requestId: row.targetId,
      notificationId: row.notificationId,
      path: '/?main=holdings-review&request=' + encodeURIComponent(row.targetId)
        + '&notification=' + encodeURIComponent(row.notificationId),
    };
  }
  if (row.targetKind === 'holdings_review_workbench' && row.targetId) {
    return {
      kind: 'holdings_review_workbench',
      requestId: row.targetId,
      notificationId: row.notificationId,
      path: '/admin.html?view=holdings-review&request=' + encodeURIComponent(row.targetId)
        + '&notification=' + encodeURIComponent(row.notificationId),
    };
  }
  if (row.targetKind === 'course_homework_review' && row.targetId) {
    const courseId = row.targetCourseId || '';
    const lessonId = row.targetLessonId || '';
    const attemptNo = row.targetAttemptNo || '';
    return {
      kind: 'course_homework_review',
      courseId: courseId,
      lessonId: lessonId,
      homeworkId: row.targetId,
      attemptNo: attemptNo ? Number(attemptNo) : null,
      notificationId: row.notificationId,
      path: '/?main=courses&course=' + encodeURIComponent(courseId)
        + '&lesson=' + encodeURIComponent(lessonId)
        + '&homework=' + encodeURIComponent(row.targetId)
        + '&tab=homework'
        + (attemptNo ? '&attempt=' + encodeURIComponent(attemptNo) : '')
        + '&notification=' + encodeURIComponent(row.notificationId),
    };
  }
  if (row.targetKind === 'course_homework_workbench' && row.targetId) {
    const attemptNo = row.targetAttemptNo || '';
    return {
      kind: 'course_homework_workbench',
      courseId: row.targetCourseId || '',
      lessonId: row.targetLessonId || '',
      homeworkId: row.targetId,
      attemptNo: attemptNo ? Number(attemptNo) : null,
      notificationId: row.notificationId,
      path: '/admin.html?view=courses&sub=grading&homework=' + encodeURIComponent(row.targetId)
        + (attemptNo ? '&attempt=' + encodeURIComponent(attemptNo) : '')
        + '&notification=' + encodeURIComponent(row.notificationId),
    };
  }
  if (row.targetKind === 'course_lesson_question' && row.targetId) {
    const courseId = row.targetCourseId || '';
    const lessonId = row.targetLessonId || '';
    return {
      kind: 'course_lesson_question',
      courseId: courseId,
      lessonId: lessonId,
      questionId: row.targetId,
      notificationId: row.notificationId,
      path: '/?main=courses&course=' + encodeURIComponent(courseId)
        + '&lesson=' + encodeURIComponent(lessonId)
        + '&question=' + encodeURIComponent(row.targetId)
        + '&notification=' + encodeURIComponent(row.notificationId),
    };
  }
  if (row.targetKind === 'course_lesson_question_reply' && row.targetId) {
    const courseId = row.targetCourseId || '';
    const lessonId = row.targetLessonId || '';
    return {
      kind: 'course_lesson_question_reply',
      courseId: courseId,
      lessonId: lessonId,
      questionId: row.targetId,
      notificationId: row.notificationId,
      path: '/?main=courses&course=' + encodeURIComponent(courseId)
        + '&lesson=' + encodeURIComponent(lessonId)
        + '&question=' + encodeURIComponent(row.targetId)
        + '&notification=' + encodeURIComponent(row.notificationId),
    };
  }
  if (row.type === 'system') {
    return {
      kind: 'notification',
      notificationId: row.notificationId,
      path: '/?main=notifications&sub=system&notification=' + encodeURIComponent(row.notificationId),
    };
  }
  return { kind: 'none' };
}

function projectInboxItem(row) {
  const invalidated = row.invalidated === true;
  // 评论通知的正文含文章标题：失效（评论/文章已删或撤回）后不再回传正文与跳转目标，
  // 只保留「内容已不可用」的结论，避免用已失效标题泄露原内容。
  const isComment = row.targetKind === 'article_comment' || row.targetKind === 'article';
  const isHoldingsReview = row.targetKind === 'holdings_review_workbench' || row.targetKind === 'holdings_review_report';
  const isCourseHomework = row.targetKind === 'course_homework_review' || row.targetKind === 'course_homework_workbench';
  const isCourseQuestion = row.targetKind === 'course_lesson_question' || row.targetKind === 'course_lesson_question_reply';
  const hideContent = invalidated && (isComment || isHoldingsReview || isCourseHomework || isCourseQuestion);
  const title = (invalidated && isCourseHomework)
    ? '课程作业动态已更新'
    : ((invalidated && isCourseQuestion) ? '课程问答动态已更新' : row.title);
  return {
    id: row.notificationId,
    recipientId: row.recipientId,
    type: row.type,
    category: row.type,
    title: title,
    body: hideContent ? '' : row.body,
    createdAt: row.createdAt,
    deliveredAt: row.deliveredAt,
    readAt: row.readAt,
    read: !!row.readAt,
    invalidated: invalidated,
    invalidationReason: row.invalidationReason || '',
    unavailable: hideContent,
    feedback: row.feedbackId
      ? {
        id: row.feedbackId,
        title: row.feedbackTitle || '',
        status: row.feedbackStatus || '',
        version: row.feedbackVersion || '',
      }
      : null,
    target: hideContent ? { kind: 'none' } : buildTarget(row),
  };
}

// ---------- 反馈完成通知（同事务写入） ----------
// 去重键按批次：同批次重复应用返回原记录；新批次重新验收可再通知，不能只按 SHA 去重。
function feedbackDedupeKey(releaseRunId, feedbackId) {
  return 'feedback.implemented:' + String(releaseRunId) + ':' + String(feedbackId);
}

async function createFeedbackImplementedNotice(client, options) {
  const opts = options || {};
  const feedbackId = String(opts.feedbackId || '');
  const releaseRunId = String(opts.releaseRunId || '');
  const appVersion = String(opts.appVersion || '').trim();
  if (!feedbackId || !releaseRunId || !appVersion) {
    throw createError(400, '生成反馈完成通知缺少反馈编号、发布批次或版本号');
  }
  const authorUsername = opts.authorUsername || null;
  const created = await store.insertNotification(client, {
    type: 'feedback',
    title: '你提交的反馈已解决',
    // 不复制反馈正文、截图、内部证据或发布 SHA
    body: '反馈#' + feedbackId + '已随版本 ' + appVersion + ' 上线，感谢你的反馈',
    targetKind: 'feedback',
    targetId: feedbackId,
    feedbackId: feedbackId,
    releaseRunId: releaseRunId,
    dedupeKey: feedbackDedupeKey(releaseRunId, feedbackId),
    payload: { appVersion: appVersion },
  });
  if (!created) return null;
  if (created.inserted === false) {
    const existing = await repository.select_public_notification_recipients([created.id, FEEDBACK_AUTHOR_SLOT], client);
    if (existing.rows[0] && existing.rows[0].count > 0) {
      return { notificationId: created.id, reused: true, authorDeleted: false };
    }
  }
  // 作者已删除仍保留唯一单收件槽位，写 skipped/author_deleted 且用户名为空
  const account = authorUsername ? await store.readAccountByUsername(client, authorUsername) : null;
  const authorDeleted = !authorUsername || !account;
  if (authorDeleted) {
    const recipient = await store.insertRecipient(client, {
      notificationId: created.id,
      recipientSlotKey: FEEDBACK_AUTHOR_SLOT,
      recipientUsername: null,
      status: 'skipped',
      skipReason: 'author_deleted',
    });
    return {
      notificationId: created.id,
      recipientId: recipient ? recipient.id : null,
      reused: created.inserted === false,
      authorDeleted: true,
    };
  }
  // 本人设置：关闭「自己反馈的处理结果」只冻结这一次投递（skipped/preference_disabled），
  // 反馈本身的状态更新、事件与发布明细照常完成；重开或重试都不补发。
  // 读取异常必须抛出，让调用方整体回滚——不能把读取失败当成用户关闭。
  const lockedPrefs = await store.lockPreferences(client, [account.subjectId]);
  const pref = lockedPrefs[0];
  const enabled = !pref || pref.feedbackImplemented !== false;
  // 反馈通知沿用原口径：只按用户名与投递时身份判定，不写主体快照（历史兼容）。
  const recipient = await store.insertRecipient(client, {
    notificationId: created.id,
    recipientSlotKey: FEEDBACK_AUTHOR_SLOT,
    recipientUsername: account.username,
    recipientIdentity: account.identity,
    status: enabled ? 'delivered' : 'skipped',
    skipReason: enabled ? '' : 'preference_disabled',
  });
  return {
    notificationId: created.id,
    recipientId: recipient ? recipient.id : null,
    reused: created.inserted === false,
    authorDeleted: false,
    preferenceDisabled: !enabled,
  };
}

// 失效：反馈离开 implemented（含回滚恢复）时调用，保留历史与已读，只标记处理状态已更新。
// 按当前事件/发布项定位：传 releaseRunId 只失效该批次；不传则失效当前所有有效完成通知（同一时刻最多一条）。
async function invalidateFeedbackNotifications(client, options) {
  const opts = options || {};
  const feedbackId = String(opts.feedbackId || '');
  if (!feedbackId) throw createError(400, '失效反馈通知缺少反馈编号');
  const reason = cleanText(opts.reason, 200) || '处理状态已更新';
  const { rows } = await repository.selectInvalidatableFeedbackNotifications({ feedbackId, releaseRunId: opts.releaseRunId }, client);
  let invalidated = 0;
  for (let i = 0; i < rows.length; i++) {
    const done = await store.invalidateNotification(client, rows[i].id, reason);
    if (done) invalidated++;
  }
  return { invalidated: invalidated, notificationIds: rows.map(function (r) { return r.id; }) };
}

// ---------- 评论通知（文章评论 / 回复 / @，同事务写入） ----------
// 规则：候选按账号主体去重、排除发送人自己；先逐原因按收件人设置过滤，
// 再保留所有仍开启且命中的原因；三个原因全关才不生成通知。
// 一条评论对每个收件人最多一条通知，去重键由数据库唯一索引兜底。
function commentDedupeKey(commentId, subjectId) {
  return 'comment:' + String(commentId) + ':' + String(subjectId);
}

async function createCommentNotices(client, ctx) {
  const context = ctx || {};
  const commentId = String(context.commentId || '');
  const articleId = String(context.articleId || '');
  if (!commentId || !articleId) throw createError(400, '生成评论通知缺少评论或文章编号');
  const articleTitle = cleanText(context.articleTitle, 60);
  const candidates = new Map();
  function push(account, reason) {
    if (!account || !account.subjectId || !account.username) return;
    if (account.subjectId === context.authorSubjectId) return;          // 不通知自己
    if (account.status && account.status !== 'active') return;          // 停用/删除不投递
    if (!candidates.has(account.subjectId)) {
      candidates.set(account.subjectId, {
        subjectId: account.subjectId, username: account.username,
        identity: account.identity || '', reasons: [],
      });
    }
    const entry = candidates.get(account.subjectId);
    if (entry.reasons.indexOf(reason) < 0) entry.reasons.push(reason);
  }
  push(context.articleAuthorAccount, 'article_comment');
  push(context.parentAuthorAccount, 'comment_reply');
  (context.mentionAccounts || []).forEach(function (a) { push(a, 'comment_mention'); });
  if (!candidates.size) return { notified: 0, recipients: [] };

  const subjects = Array.from(candidates.keys());
  // 偏好按主体稳定顺序加锁：与反馈完成、设置保存共用同一锁序，避免环形等待
  const prefs = await store.lockPreferences(client, subjects);
  const prefBySubject = new Map();
  prefs.forEach(function (p) { prefBySubject.set(p.subjectId, p); });

  const results = [];
  for (let i = 0; i < subjects.length; i++) {
    const subjectId = subjects[i];
    const entry = candidates.get(subjectId);
    const pref = prefBySubject.get(subjectId);
    const kept = COMMENT_REASONS.filter(function (reason) {
      if (entry.reasons.indexOf(reason) < 0) return false;
      if (!pref) return true;                       // 缺失记录默认全开
      return pref[prefKeyOf(reason)] !== false;
    });
    if (!kept.length) continue;
    const top = kept[0];
    const notice = await store.insertNotification(client, {
      type: 'comment',
      title: COMMENT_TITLES[top],
      body: commentBody(top, articleTitle),
      targetKind: 'article_comment',
      targetId: commentId,
      dedupeKey: commentDedupeKey(commentId, subjectId),
      // 只存定位与原因，不存评论正文、任意 URL 或私有资料
      payload: { articleId: articleId, commentId: commentId, reasons: kept },
    });
    if (!notice) continue;
    const recipient = await store.insertRecipient(client, {
      notificationId: notice.id,
      recipientSlotKey: COMMENT_RECIPIENT_SLOT,
      recipientUsername: entry.username,
      recipientIdentity: entry.identity,
      recipientSubjectId: subjectId,
      status: 'delivered',
    });
    results.push({
      subjectId: subjectId, notificationId: notice.id,
      recipientId: recipient ? recipient.id : null, reasons: kept, reused: notice.inserted === false,
    });
  }
  return { notified: results.length, recipients: results };
}

// 设置键 → 偏好列名（评论三原因共用同一套命名）
function prefKeyOf(reason) {
  if (reason === 'comment_mention') return 'commentMention';
  if (reason === 'comment_reply') return 'commentReply';
  return 'articleComment';
}

function commentBody(topReason, articleTitle) {
  const title = articleTitle ? '「' + articleTitle + '」' : '投资笔记文章';
  if (topReason === 'comment_mention') return '你在' + title + '的评论中被提到';
  if (topReason === 'comment_reply') return '你在' + title + '的评论收到了回复';
  return '你的文章' + title + '收到了新评论';
}

// ---------- 关注标的新文章通知（文章首次发布，同事务写入） ----------
// 收件人：持有（数量>0）或自选了文章关联证券/同公司股债/关联套利目标与合并方证券的其他活跃账号。
// 偏好 watchedSecurityArticle 关闭则跳过；去重键按「文章+收件主体」，重复发布/撤回再发布不重复生成。
function articleDedupeKey(articleId, subjectId) {
  return 'article.pub:' + String(articleId) + ':' + String(subjectId);
}

async function createArticlePublishedNotices(client, ctx) {
  const context = ctx || {};
  const articleId = String(context.articleId || '');
  if (!articleId) throw createError(400, '生成文章通知缺少文章编号');
  const instrumentIds = Array.from(new Set((context.instrumentIds || []).map(String).filter(Boolean)));
  const codes = Array.from(new Set((context.canonicalCodes || []).filter(Boolean)));
  if (!instrumentIds.length && !codes.length) return { notified: 0, recipients: [] };
  // 候选在库内一次算清：active、排除作者、偏好开启、防串标命中；绝不先截断再过滤。
  const accounts = await store.listArticleWatchRecipients(client, {
    instrumentIds: instrumentIds,
    canonicalCodes: codes,
    excludeSubjectId: context.authorSubjectId || null,
  });
  if (!accounts.length) return { notified: 0, recipients: [] };
  // 偏好按主体稳定顺序加锁，与评论/反馈事务共用同一锁序
  await store.lockPreferences(client, accounts.map(function (a) { return a.subjectId; }));
  const title = cleanText(context.articleTitle, 60);
  const rows = accounts.map(function (account) {
    const hits = articleHitLabels(account);
    return {
      subjectId: account.subjectId,
      username: account.username,
      identity: account.identity || '',
      articleId: articleId,
      title: '你关注的标的有新分析文章',
      body: articleWatchBody(hits, title),
      dedupeKey: articleDedupeKey(articleId, account.subjectId),
      payload: { articleId: articleId, codes: hits },
    };
  });
  const result = await store.insertArticleNotificationBatch(client, rows);
  if (result.inserted !== rows.length) {
    // 去重键已存在说明这些主体此前已收到过首发通知（撤回后再发布/重复提交）；仍然成功，只是不新增。
    return { notified: result.inserted, recipients: result.notificationIds, skippedExisting: rows.length - result.inserted };
  }
  return { notified: result.inserted, recipients: result.notificationIds };
}

// 命中标的按「持仓优先于自选、再按代码升序」排序并去重。
function articleHitLabels(account) {
  const pos = (account.positionCodes || []).map(function (c) { return String(c).toUpperCase(); });
  const watch = (account.watchCodes || []).map(function (c) { return String(c).toUpperCase(); });
  const posSorted = Array.from(new Set(pos)).sort();
  const watchSorted = Array.from(new Set(watch.filter(function (c) { return posSorted.indexOf(c) < 0; }))).sort();
  return posSorted.concat(watchSorted);
}

// 1 个：「A」；2 个：「A」「B」；3 个及以上：「A」「B」等 N 个标的
function articleWatchBody(labels, title) {
  const list = labels || [];
  const quoted = list.map(function (c) { return '「' + c + '」'; });
  let subject;
  if (!quoted.length) subject = '你持仓或自选的标的';
  else if (quoted.length === 1) subject = quoted[0];
  else if (quoted.length === 2) subject = quoted[0] + quoted[1];
  else subject = quoted[0] + quoted[1] + '等 ' + quoted.length + ' 个标的';
  return subject + '有新分析文章' + (title ? '：《' + title + '》' : '');
}

// ---------- 本人收件箱 ----------
async function listInbox(username, query, subjectId) {
  if (!username) throw createError(401, '请先登录');
  const q = query || {};
  const category = normalizeCategory(q.category);
  const limit = clampLimit(q.limit);
  const data = await store.listInbox(pool(), username, subjectId, {
    category: category,
    unreadOnly: q.unreadOnly === '1' || q.unreadOnly === 'true' || q.unreadOnly === true,
    afterId: q.cursor ? String(q.cursor) : null,
  }, limit);
  return {
    category: category,
    items: data.items.map(projectInboxItem),
    nextCursor: data.nextCursor,
    complete: data.complete,
  };
}

async function unreadCountSummary(username, subjectId) {
  if (!username) throw createError(401, '请先登录');
  return store.unreadCounts(pool(), username, subjectId);
}

async function detail(username, notificationId, subjectId) {
  if (!username) throw createError(401, '请先登录');
  const id = String(notificationId || '');
  if (!/^\d{1,19}$/.test(id)) throw createError(404, '通知不存在或无权访问');
  const row = await store.getInboxItem(pool(), id, username, subjectId);
  // 未投递、他人、已删除一律同一提示，不泄露存在性
  if (!row) throw createError(404, '通知不存在或无权访问');
  return projectInboxItem(row);
}

async function markRead(username, notificationId, subjectId) {
  if (!username) throw createError(401, '请先登录');
  const id = String(notificationId || '');
  if (!/^\d{1,19}$/.test(id)) throw createError(404, '通知不存在或无权访问');
  const row = await store.markRead(pool(), id, username, subjectId);
  if (!row) throw createError(404, '通知不存在或无权访问');
  return { id: id, readAt: row.readAt, unread: await store.unreadCounts(pool(), username, subjectId) };
}

async function markAllRead(username, category, subjectId) {
  if (!username) throw createError(401, '请先登录');
  const scope = normalizeCategory(category);
  const count = await store.markAllRead(pool(), username, subjectId, scope);
  return { category: scope, marked: count, unread: await store.unreadCounts(pool(), username, subjectId) };
}

// ---------- 在线课程作业双向站内通知（同事务写入，§5.3） ----------
// 统一规则：默认开启投递，严格尊重 notification_preferences 开关（courseHomeworkSubmitted / courseHomeworkReviewed）。
// 老师提交通知按收件人主体每人独立一条通知，保证单人撤权/移出课程时仅失效该员工收件箱记录而不影响其他老师。
const COURSE_HOMEWORK_RECIPIENT_SLOT = 'course_homework_recipient';

function courseHomeworkSubmitDedupeKey(homeworkId, attemptNo, staffSubjectId) {
  return 'course.hw.submit:' + String(homeworkId) + ':' + String(attemptNo) + ':' + String(staffSubjectId);
}

function courseHomeworkReviewDedupeKey(homeworkId, attemptNo, reviewVersionNo) {
  return 'course.hw.review:' + String(homeworkId) + ':' + String(attemptNo) + ':' + String(reviewVersionNo);
}

async function createCourseHomeworkSubmitNotices(client, ctx) {
  const c = ctx || {};
  const homeworkId = String(c.homeworkId || '');
  const courseId = String(c.courseId || '');
  const lessonId = String(c.lessonId || '');
  const attemptNo = Number(c.attemptNo || 0);
  if (!homeworkId || !courseId || !lessonId || !attemptNo) {
    throw createError(400, '生成作业提交通知缺少必要标识');
  }
  const staffList = (c.recipients || []).filter(function (r) {
    return r && r.subjectId && r.username
      && (!c.studentSubjectId || String(r.subjectId).toLowerCase() !== String(c.studentSubjectId).toLowerCase());
  });
  if (!staffList.length) return { notified: 0, notificationIds: [] };

  const subjectIds = Array.from(new Set(staffList.map(function (r) { return r.subjectId; }))).sort();
  const prefs = await store.lockPreferences(client, subjectIds);
  const prefBySub = new Map(prefs.map(function (p) { return [p.subjectId, p]; }));

  const courseTitle = cleanText(c.courseTitle, 50) || '在线课程';
  const lessonTitle = cleanText(c.lessonTitle, 50) || '课时作业';
  const studentLabel = cleanText(c.studentLabel, 30) || '学员';
  const title = '收到新的课程作业待批改';
  const body = studentLabel + '提交了《' + courseTitle + '》-「' + lessonTitle + '」第 ' + attemptNo + ' 轮作业';

  const notificationIds = [];
  for (let i = 0; i < staffList.length; i++) {
    const rec = staffList[i];
    const pref = prefBySub.get(rec.subjectId);
    if (pref && pref.courseHomeworkSubmitted === false) continue;

    const notice = await store.insertNotification(client, {
      type: 'system',
      title: title,
      body: body,
      targetKind: 'course_homework_workbench',
      targetId: homeworkId,
      dedupeKey: courseHomeworkSubmitDedupeKey(homeworkId, attemptNo, rec.subjectId),
      payload: {
        courseId: courseId,
        lessonId: lessonId,
        homeworkId: homeworkId,
        attemptNo: attemptNo,
      },
    });
    if (!notice) continue;
    await store.insertRecipient(client, {
      notificationId: notice.id,
      recipientSlotKey: COURSE_HOMEWORK_RECIPIENT_SLOT,
      recipientUsername: rec.username,
      recipientIdentity: rec.identity || '',
      recipientSubjectId: rec.subjectId,
      status: 'delivered',
    });
    notificationIds.push(notice.id);
  }
  return { notified: notificationIds.length, notificationIds: notificationIds };
}

const REVIEW_RESULT_LABELS = {
  excellent: '优秀通过',
  pass: '合格通过',
  needs_revision: '需要订正重交',
};

async function createCourseHomeworkReviewNotice(client, ctx) {
  const c = ctx || {};
  const homeworkId = String(c.homeworkId || '');
  const courseId = String(c.courseId || '');
  const lessonId = String(c.lessonId || '');
  const attemptNo = Number(c.attemptNo || 0);
  const reviewVersionNo = Number(c.reviewVersionNo || 1);
  const student = c.studentAccount;
  const studentSubId = student && (student.subjectId || student.subject_id);
  if (!homeworkId || !courseId || !lessonId || !attemptNo || !student || !studentSubId || !student.username) {
    return { notified: 0, notificationId: null };
  }
  if (student.status && student.status !== 'active') {
    return { notified: 0, notificationId: null };
  }
  const prefs = await store.lockPreferences(client, [studentSubId]);
  const pref = prefs[0];
  if (pref && pref.courseHomeworkReviewed === false) {
    return { notified: 0, notificationId: null, preferenceDisabled: true };
  }

  const courseTitle = cleanText(c.courseTitle, 50) || '在线课程';
  const lessonTitle = cleanText(c.lessonTitle, 50) || '课时作业';
  const resultLabel = REVIEW_RESULT_LABELS[c.reviewResult] || '已批改';
  const isErrata = c.revisionKind === 'errata';
  const title = isErrata ? '课程作业评语有新补充' : ('你的课程作业已批改：' + resultLabel);
  const body = '《' + courseTitle + '》-「' + lessonTitle + '」第 ' + attemptNo + ' 轮作业'
    + (isErrata ? '评语已补充修订（第 ' + reviewVersionNo + ' 版）' : ('批改结论：' + resultLabel));

  const notice = await store.insertNotification(client, {
    type: 'system',
    title: title,
    body: body,
    targetKind: 'course_homework_review',
    targetId: homeworkId,
    dedupeKey: courseHomeworkReviewDedupeKey(homeworkId, attemptNo, reviewVersionNo),
    payload: {
      courseId: courseId,
      lessonId: lessonId,
      homeworkId: homeworkId,
      attemptNo: attemptNo,
      reviewVersionNo: reviewVersionNo,
      reviewResult: c.reviewResult || '',
    },
  });
  if (!notice) return { notified: 0, notificationId: null };
  await store.insertRecipient(client, {
    notificationId: notice.id,
    recipientSlotKey: COURSE_HOMEWORK_RECIPIENT_SLOT,
    recipientUsername: student.username,
    recipientIdentity: student.identity || '',
    recipientSubjectId: studentSubId,
    status: 'delivered',
  });
  return { notified: 1, notificationId: notice.id, reused: notice.inserted === false };
}

async function invalidateCourseWorkbenchByAttempt(client, homeworkId, attemptNo, reason) {
  return store.invalidateCourseWorkbenchByAttempt(client, homeworkId, attemptNo, reason);
}

async function invalidateCourseWorkbenchForStaff(client, opts) {
  return store.invalidateCourseWorkbenchForStaff(client, opts);
}

async function createCourseQuestionNotices(client, ctx) {
  const c = ctx || {};
  const questionId = String(c.questionId || '');
  const courseId = String(c.courseId || '');
  const lessonId = String(c.lessonId || '');
  if (!questionId || !courseId || !lessonId) return { notified: 0, notificationIds: [] };

  const staffList = (c.recipients || []).filter((r) => r && r.subjectId && r.username
    && (!c.authorSubjectId || String(r.subjectId).toLowerCase() !== String(c.authorSubjectId).toLowerCase()));
  if (!staffList.length) return { notified: 0, notificationIds: [] };

  const subjectIds = Array.from(new Set(staffList.map((r) => r.subjectId))).sort();
  const prefs = await store.lockPreferences(client, subjectIds);
  const prefBySub = new Map(prefs.map((p) => [p.subjectId, p]));

  const courseTitle = cleanText(c.courseTitle, 50) || '在线课程';
  const lessonTitle = cleanText(c.lessonTitle, 50) || '课时';
  const studentLabel = cleanText(c.authorLabel, 30) || '学员';
  const snippet = cleanText(c.questionText, 80);
  const title = '收到新的课后提问待解答';
  const body = `${studentLabel}在《${courseTitle}》-「${lessonTitle}」提问：${snippet}`;

  const notificationIds = [];
  for (let i = 0; i < staffList.length; i++) {
    const rec = staffList[i];
    const pref = prefBySub.get(rec.subjectId);
    if (pref && pref.courseQuestionCreated === false) continue;

    const notice = await store.insertNotification(client, {
      type: 'system',
      title,
      body,
      targetKind: 'course_lesson_question',
      targetId: questionId,
      dedupeKey: `course.q.new:${questionId}:${rec.subjectId}`,
      payload: { courseId, lessonId, questionId },
    });
    if (!notice) continue;
    await store.insertRecipient(client, {
      notificationId: notice.id,
      recipientSlotKey: COURSE_HOMEWORK_RECIPIENT_SLOT,
      recipientUsername: rec.username,
      recipientIdentity: rec.identity || '',
      recipientSubjectId: rec.subjectId,
      status: 'delivered',
    });
    notificationIds.push(notice.id);
  }
  return { notified: notificationIds.length, notificationIds };
}

async function createCourseQuestionReplyNotice(client, ctx) {
  const c = ctx || {};
  const questionId = String(c.questionId || '');
  const replyId = String(c.replyId || '');
  const courseId = String(c.courseId || '');
  const lessonId = String(c.lessonId || '');
  const student = c.studentAccount;
  const studentSubId = student && (student.subjectId || student.subject_id);
  if (!questionId || !replyId || !courseId || !lessonId || !student || !studentSubId || !student.username) {
    return { notified: 0, notificationId: null };
  }
  if (student.status && student.status !== 'active') return { notified: 0, notificationId: null };
  if (c.replierSubjectId && String(c.replierSubjectId).toLowerCase() === String(studentSubId).toLowerCase()) {
    return { notified: 0, notificationId: null };
  }
  const prefs = await store.lockPreferences(client, [studentSubId]);
  if (prefs[0] && prefs[0].courseQuestionReplied === false) {
    return { notified: 0, notificationId: null, preferenceDisabled: true };
  }
  const courseTitle = cleanText(c.courseTitle, 50) || '在线课程';
  const lessonTitle = cleanText(c.lessonTitle, 50) || '课时';
  const snippet = cleanText(c.replyText, 80);
  const title = c.isTeacher ? '讲师回复了你的课后提问' : '你的课后提问收到新回复';
  const body = `《${courseTitle}》-「${lessonTitle}」：${snippet}`;

  const notice = await store.insertNotification(client, {
    type: 'system',
    title,
    body,
    targetKind: 'course_lesson_question_reply',
    targetId: questionId,
    dedupeKey: `course.q.reply:${questionId}:${replyId}`,
    payload: { courseId, lessonId, questionId, replyId },
  });
  if (!notice) return { notified: 0, notificationId: null };
  await store.insertRecipient(client, {
    notificationId: notice.id,
    recipientSlotKey: COURSE_HOMEWORK_RECIPIENT_SLOT,
    recipientUsername: student.username,
    recipientIdentity: student.identity || '',
    recipientSubjectId: studentSubId,
    status: 'delivered',
  });
  return { notified: 1, notificationId: notice.id };
}

async function invalidateCourseQuestionNotifications(client, questionId, reason) {
  return store.invalidateCourseQuestionNotifications(client, questionId, reason);
}

// 由 db 模块统一导出，避免服务层直接依赖连接细节
function pool() {
  return require('../db').pool;
}

module.exports = {
  CATEGORIES, FEEDBACK_AUTHOR_SLOT, COMMENT_RECIPIENT_SLOT, COMMENT_REASONS, COMMENT_TITLES,
  SYSTEM_TITLE_MAX, SYSTEM_BODY_MAX,
  createError, cleanText, clampLimit, normalizeCategory, buildTarget, projectInboxItem,
  feedbackDedupeKey, createFeedbackImplementedNotice, invalidateFeedbackNotifications,
  commentDedupeKey, createCommentNotices,
  ARTICLE_WATCHER_SLOT, articleDedupeKey, createArticlePublishedNotices,
  COURSE_HOMEWORK_RECIPIENT_SLOT, courseHomeworkSubmitDedupeKey, courseHomeworkReviewDedupeKey,
  createCourseHomeworkSubmitNotices, createCourseHomeworkReviewNotice,
  invalidateCourseWorkbenchByAttempt, invalidateCourseWorkbenchForStaff,
  createCourseQuestionNotices, createCourseQuestionReplyNotice, invalidateCourseQuestionNotifications,
  listInbox, unreadCountSummary, detail, markRead, markAllRead,
};

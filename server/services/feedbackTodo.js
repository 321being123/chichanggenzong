// ========== 反馈待办与收件（2026-11-29）==========
// 契约见 docs/意见反馈与版本发布闭环研发方案_20261023.md 第 feedback-staff-workflow 节
// 与 docs/后台功能权限研发方案_20261129.md 第 5 节。
//
// 三条口径必须分开记：
//   1. 铃铛未读数 = 站内通知的已投递未读（notification_recipients），由阅读动作改变；
//   2. 工作台待办数 = todo_state='pending' 的反馈条数，由处理动作改变；
//   3. 首次已读时间留在本轮通知上：同一轮追加留言只推进待处理水位，不新建通知，
//      所以 read_at 不会被重置；处理完成后又有新留言才开新一轮提醒。
//
// 分层：本文件只做轮次判定、收件范围选择与事务编排；SQL 在
// server/repositories/feedbackTodoRepository.js，通知写入复用 server/db/notifications。
const notifications = require('../db/notifications');
const accessControl = require('./accessControl');
const repo = require('../repositories/feedbackTodoRepository');

function createError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// 线上反馈 #144：默认关闭「反馈待处理」站内通知（Agent 处理上线验收后再发「已解决」通知）；
// 显式配置 FEEDBACK_TODO_NOTIFY_ENABLED=1 时恢复人工值班待处理站内提醒，
// 工作台待办账本（todo_state/todo_round/todo_watermark）与 #133 留言通知不受此开关影响。
function todoNotifyEnabled() {
  return String(process.env.FEEDBACK_TODO_NOTIFY_ENABLED || '0').trim() === '1';
}

// 本轮提醒的收件人：优先当前负责人；未分派时按后台收件设置选有处理能力的有效账号
async function roundRecipients(client, fb) {
  if (fb.assigneeUsername) {
    const account = await notifications.getActiveAccount(client, fb.assigneeUsername);
    return account ? [account.username] : [];
  }
  return accessControl.routingRecipients(client);
}

// 给一组账号投递一条站内通知（即时投递），返回投递人数与实际投递名单
async function deliverNoticeDetailed(client, params) {
  const created = await notifications.insertNotification(client, {
    type: 'feedback',
    title: params.title || '反馈待处理',
    body: params.body || ('反馈#' + params.feedbackId + '有新的留言需要处理'),
    targetKind: 'feedback',
    targetId: params.feedbackId,
    feedbackId: params.feedbackId,
    dedupeKey: params.dedupeKey,
    payload: params.payload || {},
  });
  if (!created || !created.inserted) return { notified: 0, usernames: [] };
  const usernames = [];
  for (const username of params.recipients) {
    const account = await notifications.getActiveAccount(client, username);
    if (!account) continue;
    const rec = await notifications.insertRecipient(client, {
      notificationId: created.id,
      recipientSlotKey: 'u:' + username,
      recipientUsername: account.username,
      recipientIdentity: account.identity,
      recipientSubjectId: account.subjectId,
      status: 'pending',
    });
    if (rec && await notifications.deliverRecipient(client, rec.id, 0)) {
      usernames.push(account.username);
    }
  }
  return { notified: usernames.length, usernames: usernames };
}

async function deliverNotice(client, params) {
  const res = await deliverNoticeDetailed(client, params);
  return res.notified;
}

// 留言进入待办（在留言写入的同一事务内调用）
// 返回 { newRound, notified, notifiedUsernames }：newRound=false 表示同一轮内的追加，只推进水位。
async function noteComment(client, params) {
  const p = params || {};
  const feedbackId = String(p.feedbackId || '');
  // commentId 为空表示「反馈本身进入待办」（提交时即入队），此时不推进待处理水位
  const commentId = p.commentId ? String(p.commentId) : null;
  if (!feedbackId) return { newRound: false, notified: 0, notifiedUsernames: [] };

  const fb = await repo.selectTodoState(feedbackId, client);
  if (!fb) return { newRound: false, notified: 0, notifiedUsernames: [] };

  const newRound = fb.todo_state !== 'pending';
  const nextRound = newRound ? (Number(fb.todo_round) || 0) + 1 : (Number(fb.todo_round) || 0);
  await repo.markPending(client, { feedbackId: feedbackId, round: nextRound, commentId: commentId, newRound: newRound });

  // 官方回复本身不给自己发待办提醒；只有新一轮的「用户留言」才投递
  if (!newRound || p.isStaff) return { newRound: newRound, notified: 0, notifiedUsernames: [] };
  // 线上反馈 #144：默认关闭「反馈待处理」站内通知，保留工作台待办账本；显式开启时同步排除操作者本人防止自扰
  if (!todoNotifyEnabled()) return { newRound: true, notified: 0, notifiedUsernames: [] };

  const actorUsername = p.actorUsername ? String(p.actorUsername).trim() : '';
  const rawRecipients = await roundRecipients(client, { assigneeUsername: fb.assignee_username });
  const recipients = actorUsername ? rawRecipients.filter(function (u) { return u !== actorUsername; }) : rawRecipients;
  if (!recipients.length) return { newRound: true, notified: 0, notifiedUsernames: [] };
  const delivered = await deliverNoticeDetailed(client, {
    feedbackId: feedbackId,
    recipients: recipients,
    dedupeKey: 'feedback.todo:' + feedbackId + ':' + nextRound,
    payload: { round: nextRound, commentId: commentId },
  });
  return { newRound: true, notified: delivered.notified, notifiedUsernames: delivered.usernames };
}

// 反馈留言全量通知管理员（#133）：无论当前待办轮次是否 pending、无论留言者是否工作人员，
// 只要在反馈中心发表留言，就向有效站点所有者 ∪ 有效收件人投递站内通知；
// 排除留言者本人与同一事务中刚由 noteComment 投递过的收件人，私密反馈严格要求 feedback.read_private。
async function notifyAdminComment(client, params) {
  const p = params || {};
  const feedbackId = String(p.feedbackId || '');
  const commentId = String(p.commentId || '');
  if (!feedbackId || !commentId) return { notified: 0, usernames: [] };

  const candidates = await accessControl.commentAdminRecipients(client, { isPrivate: !!p.isPrivate });
  const skip = new Set((p.alreadyNotified || []).concat(p.authorUsername ? [p.authorUsername] : []));
  const recipients = candidates.filter(function (u) { return !skip.has(u); });
  if (!recipients.length) return { notified: 0, usernames: [] };

  const actorLabel = String(p.authorNickname || p.authorUsername || '用户').slice(0, 40);
  const titleText = String(p.title || '').trim().slice(0, 40);
  const snippet = String(p.content || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const body = '反馈#' + feedbackId + (titleText ? '「' + titleText + '」' : '')
    + '收到来自 ' + actorLabel + ' 的新留言' + (snippet ? '：' + snippet : '');
  return deliverNoticeDetailed(client, {
    feedbackId: feedbackId,
    recipients: recipients,
    title: '反馈有新留言',
    body: body,
    dedupeKey: 'feedback.comment_admin:' + feedbackId + ':' + commentId,
    payload: { commentId: commentId, authorUsername: p.authorUsername || '' },
  });
}

// ---------- 本轮提醒收敛（认领/改派/退回/撤回共用）----------
// 方案口径：退出收件范围的人，其提醒退出当前未读；仍在范围内的人沿用原记录。
// 实现方式：失效本轮待办通知（保留历史与已读），需要的话给新的负责范围补投一条，
// 去重键带上被替换的通知编号，同一笔改派重放不会重复新建。
async function syncRoundNotice(client, params) {
  const p = params || {};
  const feedbackId = String(p.feedbackId || '');
  const reason = p.reason || '负责人变更';
  const current = await repo.selectLatestFeedbackNotification(client, feedbackId);
  const oldNoticeId = current ? current.id : '0';
  await repo.invalidateFeedbackNotifications(client, feedbackId, reason);
  if (!p.notify || !todoNotifyEnabled()) return { invalidated: !!current, notified: 0 };

  const fb = await repo.selectTodoState(feedbackId, client);
  const round = Number(fb && fb.todo_round) || 0;
  const actorUsername = p.actorUsername ? String(p.actorUsername).trim() : '';
  const rawRecipients = p.newAssignee ? [p.newAssignee] : await accessControl.routingRecipients(client);
  const recipients = actorUsername ? rawRecipients.filter(function (u) { return u !== actorUsername; }) : rawRecipients;
  if (!recipients.length) return { invalidated: !!current, notified: 0 };

  const notified = await deliverNotice(client, {
    feedbackId: feedbackId,
    recipients: recipients,
    dedupeKey: 'feedback.todo:' + feedbackId + ':' + round + ':after:' + oldNoticeId,
    payload: { round: round, reason: reason },
  });
  return { invalidated: !!current, notified: notified };
}

// 关闭待办：反馈撤回或不再需要处理时调用（保留历史与已处理时间）
async function closeTodo(client, feedbackId, reason) {
  await repo.markTodoClosed(client, feedbackId);
  return syncRoundNotice(client, { feedbackId: feedbackId, reason: reason || '反馈已关闭', notify: false });
}

// 隐藏或删除留言后重算待处理水位：水位回退到仍在当前水位之前的最后一条有效留言
async function recountWatermark(client, feedbackId) {
  return repo.recountWatermark(client, feedbackId);
}

// 领取（含直接回复时顺手认领）：并发只成功一次
async function claim(client, feedbackId, actor) {
  const claimed = await repo.claimFeedback(client, feedbackId, actor.username);
  if (claimed) {
    // 自己领取以工作台为准：失效原待领提醒，不给自己重复投递
    await syncRoundNotice(client, { feedbackId: feedbackId, reason: '已由 ' + actor.username + ' 领取', notify: false });
    return { claimed: true, assignee: claimed.assignee_username };
  }
  const current = await repo.selectAssignee(feedbackId, client);
  if (!current) throw createError(404, '反馈不存在');
  if (current.assignee_username === actor.username) return { claimed: false, assignee: actor.username };
  return { claimed: false, assignee: current.assignee_username, takenBy: current.assignee_username };
}

// 分派/改派（主管）：目标账号必须是有处理能力的有效账号
async function assignTo(client, feedbackId, assignee, actor) {
  const target = String(assignee || '').trim();
  if (!target) return releaseToQueue(client, feedbackId, actor);
  const capable = await accessControl.capableUsernames([target], client);
  if (!capable.length) throw createError(400, '目标账号没有反馈处理能力或已停用：' + target);
  const ok = await repo.setAssignee(client, feedbackId, target, actor.username);
  if (!ok) throw createError(404, '反馈不存在');
  // 改派：旧负责人的提醒退出未读，新负责人收到本轮提醒
  await syncRoundNotice(client, {
    feedbackId: feedbackId, reason: '已改派给 ' + target, notify: true, newAssignee: target,
  });
  return { assigned: true, assignee: target };
}

// 退回待领：只调整队列与接收人，待办状态保持 pending（仍算积压）
async function releaseToQueue(client, feedbackId, actor) {
  const ok = await repo.releaseToQueue(client, feedbackId, actor.username);
  if (!ok) {
    const exists = await repo.selectAssignee(feedbackId, client);
    if (!exists) throw createError(404, '反馈不存在');
    throw createError(409, '该反馈已由 ' + exists.assignee_username + ' 负责，不能由他人退回');
  }
  // 退回待领：旧负责人的提醒退出未读，按当时的有效收件策略提醒待领人
  await syncRoundNotice(client, { feedbackId: feedbackId, reason: '已退回待领', notify: true });
  return { released: true };
}

// 标记待办已处理：只改待办状态，不动反馈业务状态（业务状态另有权限）
async function completeTodo(client, feedbackId, actor, expectedWatermark) {
  // 按「所见水位」拒绝过期处理：处理期间又有新留言时整笔失败，留言与认领保留事务前结果
  const locked = await repo.lockTodoWatermark(client, feedbackId);
  if (!locked) throw createError(404, '反馈不存在');
  if (expectedWatermark !== undefined && expectedWatermark !== null && String(expectedWatermark) !== ''
      && String(locked.watermark) !== String(expectedWatermark)) {
    throw createError(409, '这期间该反馈又有新留言，请刷新后再标记已处理');
  }
  const done = await repo.markTodoDone(client, feedbackId, actor.username);
  if (!done) throw createError(409, '只有负责人可以把该反馈标记为已处理');
  // 处理完成后本轮提醒退出未读；历史保留处理时间与操作者
  await syncRoundNotice(client, { feedbackId: feedbackId, reason: '本轮已处理', notify: false });
  return { done: true };
}

// 工作台待办数（与铃铛未读数分开计算）：处理员只算自己的与未分派的，主管算全部积压；
// 线上反馈 #232：额外返回 unhandled（status='new' 且未撤回的未处理反馈数），供后台导航角标与总览提醒专用。
async function todoCount(actor) {
  const row = await repo.countTodo(actor.username, !!actor.canAssign);
  return {
    total: Number(row && row.total) || 0,
    mine: Number(row && row.mine) || 0,
    unassigned: Number(row && row.unassigned) || 0,
    unhandled: Number(row && row.unhandled) || 0,
  };
}

// 主管看积压：按负责人分组，便于排班与催办
async function backlog(actor) {
  if (!actor.canAssign) throw createError(403, '无权限：需要 feedback.assign 权限');
  return repo.selectBacklog();
}

module.exports = {
  todoNotifyEnabled, noteComment, notifyAdminComment, claim, assignTo, releaseToQueue, completeTodo, closeTodo, recountWatermark,
  syncRoundNotice, todoCount, backlog, roundRecipients,
};

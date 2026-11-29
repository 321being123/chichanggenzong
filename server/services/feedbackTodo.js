// ========== 反馈待办与收件（2026-11-29）==========
// 契约见 docs/意见反馈与版本发布闭环研发方案_20261023.md 第 feedback-staff-workflow 节
// 与 docs/后台功能权限研发方案_20261129.md 第 5 节。
//
// 三条口径必须分开记：
//   1. 铃铛未读数 = 站内通知的已投递未读（notification_recipients），由阅读动作改变；
//   2. 工作台待办数 = todo_state='pending' 的反馈条数，由处理动作改变；
//   3. 首次已读时间留在本轮通知上：同一轮追加留言只推进待处理水位，不新建通知，
//      所以 read_at 不会被重置；处理完成后又有新留言才开新一轮提醒。
const { pool } = require('../db/connection');
const notifications = require('../db/notifications');
const accessControl = require('./accessControl');

function createError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// 本轮提醒的收件人：优先当前负责人；未分派时按后台收件设置选有处理能力的有效账号
async function roundRecipients(client, fb) {
  if (fb.assigneeUsername) {
    const account = await notifications.getActiveAccount(client, fb.assigneeUsername);
    return account ? [account.username] : [];
  }
  return accessControl.routingRecipients(client);
}

// 留言进入待办（在留言写入的同一事务内调用）
// 返回 { newRound, notified }：newRound=false 表示同一轮内的追加，只推进水位。
async function noteComment(client, params) {
  const p = params || {};
  const feedbackId = String(p.feedbackId || '');
  // commentId 为空表示「反馈本身进入待办」（提交时即入队），此时不推进待处理水位
  const commentId = p.commentId ? String(p.commentId) : null;
  if (!feedbackId) return { newRound: false, notified: 0 };

  const { rows } = await client.query(
    `SELECT todo_state, todo_round, assignee_username, title
       FROM public.feedbacks WHERE id=$1`, [feedbackId]);
  const fb = rows[0];
  if (!fb) return { newRound: false, notified: 0 };

  const state = fb.todo_state;
  const round = Number(fb.todo_round) || 0;
  const assignee = fb.assignee_username;
  const newRound = state !== 'pending';
  const nextRound = newRound ? round + 1 : round;

  // 水位只前进，避免乱序重放把待处理位置往回拉
  await client.query(
    `UPDATE public.feedbacks
        SET todo_state = 'pending',
            todo_round = $2,
            todo_watermark = CASE WHEN $3::bigint IS NULL THEN todo_watermark
                                  ELSE GREATEST(todo_watermark, $3::bigint) END,
            todo_done_at = CASE WHEN $4 THEN NULL ELSE todo_done_at END,
            updated_at = now()
      WHERE id = $1`,
    [feedbackId, nextRound, commentId, newRound]
  );

  // 官方回复本身不给自己发待办提醒；只有新一轮的「用户留言」才投递
  if (!newRound || p.isStaff) return { newRound: newRound, notified: 0 };

  const recipients = await roundRecipients(client, { assigneeUsername: assignee });
  if (!recipients.length) return { newRound: true, notified: 0 };

  const created = await notifications.insertNotification(client, {
    type: 'feedback',
    title: '反馈待处理',
    body: '反馈#' + feedbackId + '有新的留言需要处理',
    targetKind: 'feedback',
    targetId: feedbackId,
    feedbackId: feedbackId,
    dedupeKey: 'feedback.todo:' + feedbackId + ':' + nextRound,
    payload: { round: nextRound, commentId: commentId },
  });
  if (!created || !created.inserted) return { newRound: true, notified: 0 };

  let notified = 0;
  for (const username of recipients) {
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
    if (!rec) continue;
    // 站内通知当场投递：本轮没有外部渠道，投递即 delivered
    if (await notifications.deliverRecipient(client, rec.id, 0)) notified++;
  }
  return { newRound: true, notified: notified };
}

// ---------- 本轮提醒收敛（认领/改派/退回/撤回共用）----------
// 方案口径：退出收件范围的人，其提醒退出当前未读；仍在范围内的人沿用原记录。
// 实现方式：失效本轮待办通知（保留历史与已读），需要的话给新的负责范围补投一条，
// 去重键带上被替换的通知编号，同一笔改派重放不会重复新建。
async function syncRoundNotice(client, params) {
  const p = params || {};
  const feedbackId = String(p.feedbackId || '');
  const reason = p.reason || '负责人变更';
  const current = await client.query(
    `SELECT id::text AS id FROM public.notifications
      WHERE feedback_id = $1 AND target_kind = 'feedback' AND invalidated_at IS NULL
      ORDER BY id DESC LIMIT 1`, [feedbackId]);
  const oldNoticeId = current.rows[0] ? current.rows[0].id : '0';
  if (current.rows[0]) {
    await client.query(
      `UPDATE public.notifications
          SET invalidated_at = COALESCE(invalidated_at, now()), invalidation_reason = $2
        WHERE id = $1`, [oldNoticeId, reason]);
  }
  if (!p.notify) return { invalidated: !!current.rows[0], notified: 0 };

  const fb = (await client.query(
    'SELECT todo_round FROM public.feedbacks WHERE id = $1', [feedbackId])).rows[0];
  const round = Number(fb && fb.todo_round) || 0;
  const recipients = p.newAssignee ? [p.newAssignee] : await accessControl.routingRecipients(client);
  if (!recipients.length) return { invalidated: !!current.rows[0], notified: 0 };

  const created = await notifications.insertNotification(client, {
    type: 'feedback',
    title: '反馈待处理',
    body: '反馈#' + feedbackId + '有新的留言需要处理',
    targetKind: 'feedback',
    targetId: feedbackId,
    feedbackId: feedbackId,
    dedupeKey: 'feedback.todo:' + feedbackId + ':' + round + ':after:' + oldNoticeId,
    payload: { round: round, reason: reason },
  });
  if (!created || !created.inserted) return { invalidated: !!current.rows[0], notified: 0 };
  let notified = 0;
  for (const username of recipients) {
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
    if (rec && await notifications.deliverRecipient(client, rec.id, 0)) notified++;
  }
  return { invalidated: !!current.rows[0], notified: notified };
}

// 关闭待办：反馈撤回或不再需要处理时调用（保留历史与已处理时间）
async function closeTodo(client, feedbackId, reason) {
  await client.query(
    `UPDATE public.feedbacks
        SET todo_state = 'done', todo_done_at = now(), updated_at = now()
      WHERE id = $1 AND todo_state <> 'done'`, [feedbackId]);
  return syncRoundNotice(client, { feedbackId: feedbackId, reason: reason || '反馈已关闭', notify: false });
}

// 隐藏或删除留言后重算待处理水位：水位回退到仍在当前水位之前的最后一条有效留言
async function recountWatermark(client, feedbackId) {
  const { rows } = await client.query(
    `UPDATE public.feedbacks f
        SET todo_watermark = COALESCE((
              SELECT max(c.id) FROM public.feedback_comments c
               WHERE c.feedback_id = f.id
                 AND c.hidden_at IS NULL AND c.deleted_at IS NULL
                 AND c.id <= f.todo_watermark
            ), 0),
            updated_at = now()
      WHERE f.id = $1
      RETURNING todo_watermark::text AS watermark`, [feedbackId]);
  return rows[0] ? rows[0].watermark : null;
}

// 领取（含直接回复时顺手认领）：并发只成功一次
async function claim(client, feedbackId, actor) {
  const { rows } = await client.query(
    `UPDATE public.feedbacks
        SET assignee_username = $2,
            assignee_subject_id = (SELECT subject_id FROM public.users WHERE username=$2),
            assigned_at = now(), assigned_by = $3,
            todo_state = CASE WHEN todo_state = 'none' THEN 'pending' ELSE todo_state END,
            updated_at = now()
      WHERE id = $1 AND assignee_username IS NULL
      RETURNING id, assignee_username`,
    [feedbackId, actor.username, actor.username]
  );
  if (rows[0]) {
    // 自己领取以工作台为准：失效原待领提醒，不给自己重复投递
    await syncRoundNotice(client, { feedbackId: feedbackId, reason: '已由 ' + actor.username + ' 领取', notify: false });
    return { claimed: true, assignee: rows[0].assignee_username };
  }
  const current = await client.query('SELECT assignee_username FROM public.feedbacks WHERE id=$1', [feedbackId]);
  if (!current.rows[0]) throw createError(404, '反馈不存在');
  if (current.rows[0].assignee_username === actor.username) return { claimed: false, assignee: actor.username };
  return { claimed: false, assignee: current.rows[0].assignee_username, takenBy: current.rows[0].assignee_username };
}

// 退回待领：只调整队列与接收人，待办状态保持 pending（仍算积压）
async function releaseToQueue(client, feedbackId, actor) {
  const { rows } = await client.query(
    `UPDATE public.feedbacks
        SET assignee_username = NULL, assignee_subject_id = NULL,
            assigned_at = NULL, assigned_by = $2, updated_at = now()
      WHERE id = $1 AND (assignee_username IS NULL OR assignee_username = $2)
      RETURNING id`,
    [feedbackId, actor.username]
  );
  if (!rows[0]) {
    const exists = await client.query('SELECT assignee_username FROM public.feedbacks WHERE id=$1', [feedbackId]);
    if (!exists.rows[0]) throw createError(404, '反馈不存在');
    throw createError(409, '该反馈已由 ' + exists.rows[0].assignee_username + ' 负责，不能由他人退回');
  }
  // 退回待领：旧负责人的提醒退出未读，按当时的有效收件策略提醒待领人
  await syncRoundNotice(client, { feedbackId: feedbackId, reason: '已退回待领', notify: true });
  return { released: true };
}

// 分派/改派（主管）：目标账号必须是有处理能力的有效账号
async function assignTo(client, feedbackId, assignee, actor) {
  const target = String(assignee || '').trim();
  if (!target) return releaseToQueue(client, feedbackId, actor);
  const { rows: capable } = await client.query(
    `SELECT DISTINCT u.username FROM public.users u
       JOIN public.auth_member_roles mr ON mr.username = u.username AND mr.subject_id = u.subject_id
       JOIN public.auth_roles ar ON ar.code = mr.role_code AND ar.is_active
       JOIN public.auth_role_permissions rp ON rp.role_code = ar.code
      WHERE u.username = $1 AND u.status = 'active' AND rp.permission = 'feedback.handle'`,
    [target]
  );
  if (!capable[0]) throw createError(400, '目标账号没有反馈处理能力或已停用：' + target);
  const { rows } = await client.query(
    `UPDATE public.feedbacks
        SET assignee_username = $2,
            assignee_subject_id = (SELECT subject_id FROM public.users WHERE username=$2),
            assigned_at = now(), assigned_by = $3, updated_at = now()
      WHERE id = $1
      RETURNING id`,
    [feedbackId, target, actor.username]
  );
  if (!rows[0]) throw createError(404, '反馈不存在');
  // 改派：旧负责人的提醒退出未读，新负责人收到本轮提醒
  await syncRoundNotice(client, {
    feedbackId: feedbackId, reason: '已改派给 ' + target, notify: true, newAssignee: target,
  });
  return { assigned: true, assignee: target };
}

// 标记待办已处理：只改待办状态，不动反馈业务状态（业务状态另有权限）
async function completeTodo(client, feedbackId, actor, expectedWatermark) {
  // 按「所见水位」拒绝过期处理：处理期间又有新留言时整笔失败，留言与认领保留事务前结果
  const locked = await client.query(
    'SELECT todo_watermark::text AS watermark FROM public.feedbacks WHERE id=$1 FOR UPDATE', [feedbackId]);
  if (!locked.rows[0]) throw createError(404, '反馈不存在');
  if (expectedWatermark !== undefined && expectedWatermark !== null && String(expectedWatermark) !== ''
      && String(locked.rows[0].watermark) !== String(expectedWatermark)) {
    throw createError(409, '这期间该反馈又有新留言，请刷新后再标记已处理');
  }
  const { rows } = await client.query(
    `UPDATE public.feedbacks
        SET todo_state = 'done', todo_done_at = now(), todo_round = todo_round + 1, updated_at = now()
      WHERE id = $1 AND (assignee_username IS NULL OR assignee_username = $2)
      RETURNING id`,
    [feedbackId, actor.username]
  );
  if (!rows[0]) {
    const exists = await client.query('SELECT id FROM public.feedbacks WHERE id=$1', [feedbackId]);
    if (!exists.rows[0]) throw createError(404, '反馈不存在');
    throw createError(409, '只有负责人可以把该反馈标记为已处理');
  }
  // 处理完成后本轮提醒退出未读；历史保留处理时间与操作者
  await syncRoundNotice(client, { feedbackId: feedbackId, reason: '本轮已处理', notify: false });
  return { done: true };
}

// 工作台待办数（与铃铛未读数分开计算）：处理员只算自己的与未分派的，主管算全部积压
async function todoCount(actor) {
  const { rows } = await pool.query(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE assignee_username = $1)::int AS mine,
            count(*) FILTER (WHERE assignee_username IS NULL)::int AS unassigned
       FROM public.feedbacks
      WHERE todo_state = 'pending'
        AND ($2::boolean OR assignee_username IS NULL OR assignee_username = $1)`,
    [actor.username, !!actor.canAssign]
  );
  return { total: rows[0].total, mine: rows[0].mine, unassigned: rows[0].unassigned };
}

// 主管看积压：按负责人分组，便于排班与催办
async function backlog(actor) {
  if (!actor.canAssign) throw createError(403, '无权限：需要 feedback.assign 权限');
  const { rows } = await pool.query(
    `SELECT COALESCE(assignee_username, '') AS assignee, count(*)::int AS total,
            min(updated_at) AS oldest
       FROM public.feedbacks
      WHERE todo_state = 'pending'
      GROUP BY COALESCE(assignee_username, '')
      ORDER BY total DESC, assignee`
  );
  return rows;
}

module.exports = { noteComment, claim, assignTo, releaseToQueue, completeTodo, closeTodo, recountWatermark,
  syncRoundNotice, todoCount, backlog, roundRecipients };

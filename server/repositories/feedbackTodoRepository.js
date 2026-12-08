// 反馈待办的数据访问（2026-11-29 分层整改）
// 职责：只放 SQL 与行映射；轮次判定、收件范围选择、事务编排留在
// server/services/feedbackTodo.js。SQL 必须留在 repository 角色文件内（分层静态门禁强制）。
const { pool } = require('../db/connection');

function runner(executor) {
  return executor && typeof executor.query === 'function' ? executor : pool;
}

async function selectTodoState(feedbackId, executor) {
  const { rows } = await runner(executor).query(
    `SELECT todo_state, todo_round, assignee_username,
            todo_watermark::text AS watermark, title
       FROM public.feedbacks WHERE id=$1`, [feedbackId]);
  return rows[0] || null;
}

async function lockTodoWatermark(client, feedbackId) {
  const { rows } = await client.query(
    'SELECT todo_watermark::text AS watermark, assignee_username FROM public.feedbacks WHERE id=$1 FOR UPDATE',
    [feedbackId]);
  return rows[0] || null;
}

// 进入/推进待办：水位只前进（commentId 为空时不动水位）
async function markPending(client, params) {
  await client.query(
    `UPDATE public.feedbacks
        SET todo_state = 'pending',
            todo_round = $2,
            todo_watermark = CASE WHEN $3::bigint IS NULL THEN todo_watermark
                                  ELSE GREATEST(todo_watermark, $3::bigint) END,
            todo_done_at = CASE WHEN $4 THEN NULL ELSE todo_done_at END,
            updated_at = now()
      WHERE id = $1`,
    [params.feedbackId, params.round, params.commentId, params.newRound]);
}

async function markTodoDone(client, feedbackId, actorUsername) {
  const { rows } = await client.query(
    `UPDATE public.feedbacks
        SET todo_state = 'done', todo_done_at = now(), todo_round = todo_round + 1, updated_at = now()
      WHERE id = $1 AND (assignee_username IS NULL OR assignee_username = $2)
      RETURNING id`,
    [feedbackId, actorUsername]);
  return rows.length > 0;
}

async function markTodoClosed(client, feedbackId) {
  await client.query(
    `UPDATE public.feedbacks
        SET todo_state = 'done', todo_done_at = now(), updated_at = now()
      WHERE id = $1 AND todo_state <> 'done'`, [feedbackId]);
}

// 隐藏/删除留言后把水位退回到当前水位之前的最后一条有效留言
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

async function claimFeedback(client, feedbackId, actorUsername) {
  const { rows } = await client.query(
    `UPDATE public.feedbacks
        SET assignee_username = $2,
            assignee_subject_id = (SELECT subject_id FROM public.users WHERE username=$2),
            assigned_at = now(), assigned_by = $3,
            todo_state = CASE WHEN todo_state = 'none' THEN 'pending' ELSE todo_state END,
            updated_at = now()
      WHERE id = $1 AND assignee_username IS NULL
      RETURNING id, assignee_username`,
    [feedbackId, actorUsername, actorUsername]);
  return rows[0] || null;
}

async function selectAssignee(feedbackId, executor) {
  const { rows } = await runner(executor).query(
    'SELECT assignee_username FROM public.feedbacks WHERE id=$1', [feedbackId]);
  return rows[0] || null;
}

async function releaseToQueue(client, feedbackId, actorUsername) {
  const { rows } = await client.query(
    `UPDATE public.feedbacks
        SET assignee_username = NULL, assignee_subject_id = NULL,
            assigned_at = NULL, assigned_by = $2, updated_at = now()
      WHERE id = $1 AND (assignee_username IS NULL OR assignee_username = $2)
      RETURNING id`,
    [feedbackId, actorUsername]);
  return rows.length > 0;
}

async function setAssignee(client, feedbackId, target, actorUsername) {
  const { rows } = await client.query(
    `UPDATE public.feedbacks
        SET assignee_username = $2,
            assignee_subject_id = (SELECT subject_id FROM public.users WHERE username=$2),
            assigned_at = now(), assigned_by = $3, updated_at = now()
      WHERE id = $1
      RETURNING id`,
    [feedbackId, target, actorUsername]);
  return rows.length > 0;
}

async function selectLatestFeedbackNotification(client, feedbackId) {
  const { rows } = await client.query(
    `SELECT id::text AS id FROM public.notifications
      WHERE feedback_id = $1 AND target_kind = 'feedback' AND invalidated_at IS NULL
      ORDER BY id DESC LIMIT 1`, [feedbackId]);
  return rows[0] || null;
}

async function invalidateFeedbackNotifications(client, feedbackId, reason) {
  await client.query(
    `UPDATE public.notifications
        SET invalidated_at = COALESCE(invalidated_at, now()), invalidation_reason = $2
      WHERE feedback_id = $1 AND target_kind = 'feedback' AND invalidated_at IS NULL`,
    [feedbackId, reason]);
}

async function countTodo(actorUsername, includeAll, executor) {
  const { rows } = await runner(executor).query(
    `SELECT count(*) FILTER (WHERE todo_state = 'pending'
                               AND status NOT IN ('implemented', 'duplicate', 'declined')
                               AND withdrawn_at IS NULL
                               AND ($2::boolean OR assignee_username IS NULL OR assignee_username = $1))::int AS total,
            count(*) FILTER (WHERE todo_state = 'pending'
                               AND status NOT IN ('implemented', 'duplicate', 'declined')
                               AND withdrawn_at IS NULL
                               AND assignee_username = $1)::int AS mine,
            count(*) FILTER (WHERE todo_state = 'pending'
                               AND status NOT IN ('implemented', 'duplicate', 'declined')
                               AND withdrawn_at IS NULL
                               AND assignee_username IS NULL)::int AS unassigned,
            count(*) FILTER (WHERE status = 'new' AND withdrawn_at IS NULL)::int AS unhandled
       FROM public.feedbacks`,
    [actorUsername, !!includeAll]);
  return rows[0];
}

async function selectBacklog(executor) {
  const { rows } = await runner(executor).query(
    `SELECT COALESCE(assignee_username, '') AS assignee, count(*)::int AS total,
            min(updated_at) AS oldest
       FROM public.feedbacks
      WHERE todo_state = 'pending'
        AND status NOT IN ('implemented', 'duplicate', 'declined')
        AND withdrawn_at IS NULL
      GROUP BY COALESCE(assignee_username, '')
      ORDER BY total DESC, assignee`, []);
  return rows;
}

module.exports = {
  selectTodoState, lockTodoWatermark, markPending, markTodoDone, markTodoClosed,
  recountWatermark, claimFeedback, selectAssignee, releaseToQueue, setAssignee,
  selectLatestFeedbackNotification, invalidateFeedbackNotifications,
  countTodo, selectBacklog,
};

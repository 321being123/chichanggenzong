// ========== 反馈待办与收件规则测试（2026-11-29）==========
// 覆盖：留言进入待办、同一轮追加只推进水位、处理完成后的新一轮提醒、
// 直接回复认领、并发领取只成功一次、退回待领、分派能力校验，
// 以及「铃铛未读数」与「工作台待办数」分别计算。
// 在临时数据库中执行（与业务库隔离）：建库 → 全量迁移 → 断言 → 删库。
// 连不上本地 PostgreSQL 时明确标记跳过（不视为通过）。
const assert = require('assert');
const path = require('path');
const { Client } = require('pg');

require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

let pass = 0, fail = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; failures.push(name + ' :: ' + (e && e.message)); console.log('  ✗ ' + name + ' —— ' + (e && e.message)); }
}

function baseConfig() {
  return {
    host: process.env.PGHOST || 'localhost',
    port: Number(process.env.PGPORT || 5432),
    user: process.env.PGUSER || 'postgres',
    password: process.env.PGPASSWORD || '',
  };
}

(async () => {
  const tmpDb = 'portfolio_test_todo_' + Date.now();
  const admin = new Client(Object.assign(baseConfig(), { database: process.env.PGDATABASE || 'portfolio' }));
  admin.on('error', () => {});
  try {
    await admin.connect();
  } catch (e) {
    console.log('--- 反馈待办与收件测试 ---');
    console.log('SKIP：本地 PostgreSQL 不可用（' + e.message + '），本文件未验证。');
    process.exit(0);
  }

  try {
    await require('./helpers/migrated-database').createMigratedDatabase(admin, tmpDb);
    process.env.PGDATABASE = tmpDb;
    delete process.env.DATABASE_URL;

    const { pool } = require('../db');
    if (pool && typeof pool.on === 'function') pool.on('error', () => {});
    const store = require('../db/feedback');
    const notifications = require('../db/notifications');
    const service = require('../services/feedbackService');
    const todoSvc = require('../services/feedbackTodo');
    const accessControl = require('../services/accessControl');
    const { grantRoles, GRANTS } = require('./helpers/access-roles');

    console.log('--- 反馈待办与收件测试（临时库 ' + tmpDb + '）---');

    await accessControl.syncBuiltinRoles();
    await pool.query(
      `INSERT INTO public.users (username, password, nickname, role, status)
       VALUES ('agent1','x','处理员甲','user','active'),('agent2','x','处理员乙','user','active'),
              ('sup1','x','主管','user','active'),('alice','x','Alice','user','active')`
    );
    // agent1/agent2：处理员；sup1：反馈主管（含分派）；alice 无后台角色
    await grantRoles(pool, 'agent1', ['role.feedback_agent']);
    await grantRoles(pool, 'agent2', ['role.feedback_agent']);
    await grantRoles(pool, 'sup1', ['role.feedback_supervisor']);

    const alice = service.actorFromGrants('alice', []);
    const agent1 = service.actorFromGrants('agent1', GRANTS.agent);
    const agent2 = service.actorFromGrants('agent2', GRANTS.agent);
    const supervisor = service.actorFromGrants('sup1', GRANTS.agent.concat(['feedback.assign']));

    async function newFeedback(title) {
      const created = await service.createFeedback(alice, {
        type: 'bug', title: title, description: '待办测试用描述内容', pagePath: '/?main=home', visibility: 'public',
      }, []);
      return created.id;
    }

    async function notificationRows(feedbackId) {
      const { rows } = await pool.query(
        `SELECT n.id::text AS id, n.dedupe_key AS "dedupeKey",
                r.recipient_username AS "recipientUsername", r.status, r.read_at AS "readAt"
           FROM public.notifications n
           LEFT JOIN public.notification_recipients r ON r.notification_id = n.id
          WHERE n.feedback_id = $1
          ORDER BY n.id`, [feedbackId]);
      return rows;
    }

    // 收件设置：未分派的新留言投给 agent1
    const routing = await accessControl.readRouting();
    await accessControl.saveRouting({
      recipients: ['agent1'], includePrivate: false,
      expectedVersion: routing.configVersion, actor: 'sup1', requestId: 'test',
    });

    const prevTodoNotify = process.env.FEEDBACK_TODO_NOTIFY_ENABLED;

    await test('线上反馈 #144：默认关闭「反馈待处理」站内提醒，仅记工作台待办不发铃铛通知', async function () {
      delete process.env.FEEDBACK_TODO_NOTIFY_ENABLED;
      assert.strictEqual(todoSvc.todoNotifyEnabled(), false, '默认必须关闭待处理站内提醒');
      const quietId = await newFeedback('默认静默待办');
      const fbQuiet = await store.getFeedback(pool, quietId);
      assert.strictEqual(fbQuiet.todoState, 'pending', '工作台待办账本仍须记为 pending');
      assert.strictEqual(Number(fbQuiet.todoRound), 1);
      const rows = await notificationRows(quietId);
      assert.strictEqual(rows.length, 0, '默认关闭时不得生成「反馈待处理」站内通知');
      // 改派也不应重新投递待处理通知
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await todoSvc.assignTo(c, quietId, 'agent2', supervisor);
        await c.query('COMMIT');
      } finally { c.release(); }
      const rowsAfterAssign = await notificationRows(quietId);
      assert.strictEqual(rowsAfterAssign.length, 0, '开关关闭时改派也不应投递待处理通知');
    });

    // 以下验证显式开启 FEEDBACK_TODO_NOTIFY_ENABLED=1 时的人工值班轮次/水位/改派提醒契约与防自扰
    process.env.FEEDBACK_TODO_NOTIFY_ENABLED = '1';

    await test('线上反馈 #144：显式开启待处理提醒时，提交人本人作为收件人不会收到自扰提醒', async function () {
      const selfCreated = await service.createFeedback(agent1, {
        type: 'bug', title: '管理员自己提交的反馈', description: '验证防自扰过滤', pagePath: '/?main=home', visibility: 'public',
      }, []);
      const rows = await notificationRows(selfCreated.id);
      assert.strictEqual(rows.length, 0, '收件人仅含提交人本人时不应给自己发待处理提醒');
      const fbSelf = await store.getFeedback(pool, selfCreated.id);
      assert.strictEqual(fbSelf.todoState, 'pending', '工作台待办仍正常记录');
    });

    let fbId = null;

    await test('提交反馈即进入待办并给有效收件人投递首轮提醒', async function () {
      fbId = await newFeedback('待办提醒');
      const fbNew = await store.getFeedback(pool, fbId);
      assert.strictEqual(fbNew.todoState, 'pending', '提交后应直接进入工作台待办');
      assert.strictEqual(Number(fbNew.todoRound), 1);
      const first = await notificationRows(fbId);
      assert.strictEqual(first.length, 1, '应生成一条待办提醒');
      assert.strictEqual(first[0].recipientUsername, 'agent1');
      assert.strictEqual(first[0].status, 'delivered');

      // 首轮提醒已发出，接下来的用户留言属于同一轮：只推进待处理水位
      const r = await service.addComment(fbId, alice, '补充一个现象：刷新后仍然失败', null);
      assert.strictEqual(r.todo.newRound, false, '同一轮内追加留言不应重复提醒');
      const fb = await store.getFeedback(pool, fbId);
      assert.strictEqual(fb.todoState, 'pending');
      assert.strictEqual(String(fb.todoWatermark), String(r.id));
      assert.strictEqual(Number(fb.todoRound), 1);
    });

    await test('同一轮追加只推进水位：不新建提醒，已读时间不被重置', async function () {
      const rows = await notificationRows(fbId);
      const noticeId = rows[0].id;
      await notifications.markRead(pool, noticeId, 'agent1', (await pool.query(
        'SELECT subject_id::text AS s FROM public.users WHERE username=$1', ['agent1'])).rows[0].s);
      const before = (await notificationRows(fbId))[0];
      assert.ok(before.readAt, '已读时间应已写入');

      const second = await service.addComment(fbId, alice, '又发现一个复现步骤', null);
      assert.strictEqual(second.todo.newRound, false, '同一轮追加不应开新一轮');
      const after = await notificationRows(fbId);
      assert.strictEqual(after.length, 1, '同一轮不应新增提醒');
      assert.strictEqual(String(after[0].readAt), String(before.readAt), '首次已读时间必须保留');
      const fb = await store.getFeedback(pool, fbId);
      assert.strictEqual(String(fb.todoWatermark), String(second.id), '待处理水位应推进到最新留言');
    });

    await test('铃铛未读数与工作台待办数分别计算', async function () {
      const agentSubject = (await pool.query(
        'SELECT subject_id::text AS s FROM public.users WHERE username=$1', ['agent1'])).rows[0].s;
      const unread = await notifications.unreadCounts(pool, 'agent1', agentSubject);
      const todo = await todoSvc.todoCount(agent1);
      assert.strictEqual(Number(unread.total), 0, '已读后铃铛未读应为 0');
      assert.ok(todo.total >= 1, '工作台待办仍应为 1 条以上');
    });

    await test('标记待办已处理后待办数下降，用户再留言开新一轮提醒', async function () {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await todoSvc.completeTodo(client, fbId, agent1);
        await client.query('COMMIT');
      } finally { client.release(); }
      const fbDone = await store.getFeedback(pool, fbId);
      assert.strictEqual(fbDone.todoState, 'done');

      const third = await service.addComment(fbId, alice, '还有一个新问题需要确认', null);
      assert.strictEqual(third.todo.newRound, true, '处理完成后的新留言应开新一轮');
      const rows = await notificationRows(fbId);
      assert.strictEqual(rows.length, 2, '新一轮应新增一条提醒');
      const fbAgain = await store.getFeedback(pool, fbId);
      assert.strictEqual(Number(fbAgain.todoRound), Number(fbDone.todoRound) + 1);
    });

    await test('直接回复时原子认领，已有负责人时不再改派自己', async function () {
      const id = await newFeedback('回复即认领');
      const replied = await service.addComment(id, agent2, '我是处理员乙，先接手看看', null);
      assert.strictEqual(replied.claimed, true, '未分派时回复应认领');
      let fb = await store.getFeedback(pool, id);
      assert.strictEqual(fb.assigneeUsername, 'agent2');

      const again = await service.addComment(id, agent1, '处理员甲也回一句', null);
      assert.strictEqual(again.claimed, false, '已有负责人时不应改派');
      fb = await store.getFeedback(pool, id);
      assert.strictEqual(fb.assigneeUsername, 'agent2');
    });

    await test('并发领取只成功一次', async function () {
      const id = await newFeedback('并发领取');
      const attempt = async function (actor) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const r = await todoSvc.claim(client, id, actor);
          await client.query('COMMIT');
          return r;
        } catch (e) { await client.query('ROLLBACK').catch(function () {}); throw e; }
        finally { client.release(); }
      };
      const results = await Promise.all([attempt(agent1), attempt(agent2)]);
      const won = results.filter(function (r) { return r.claimed; });
      assert.strictEqual(won.length, 1, '并发领取只允许一个成功');
      const fb = await store.getFeedback(pool, id);
      assert.ok(['agent1', 'agent2'].indexOf(fb.assigneeUsername) >= 0);
    });

    await test('退回待领只清接收人，待办仍算积压', async function () {
      const id = await newFeedback('退回待领');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await todoSvc.claim(client, id, agent1);
        await todoSvc.releaseToQueue(client, id, agent1);
        await client.query('COMMIT');
      } finally { client.release(); }
      const fb = await store.getFeedback(pool, id);
      assert.strictEqual(fb.assigneeUsername, null);
      assert.strictEqual(fb.todoState, 'pending', '退回后仍未处理，应保持在待办里');
      await assert.rejects(function () { return todoSvc.backlog(agent1); }, /feedback\.assign/);
      const groups = await todoSvc.backlog(supervisor);
      assert.ok(Array.isArray(groups) && groups.length >= 1, '主管应能查看积压分组');
    });

    await test('分派只允许给有处理能力的有效账号', async function () {
      const id = await newFeedback('分派校验');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await assert.rejects(function () { return todoSvc.assignTo(client, id, 'alice', supervisor); },
          /没有反馈处理能力/);
        const ok = await todoSvc.assignTo(client, id, 'agent1', supervisor);
        assert.strictEqual(ok.assignee, 'agent1');
        await client.query('COMMIT');
      } catch (e) { await client.query('ROLLBACK').catch(function () {}); throw e; }
      finally { client.release(); }
    });

    await test('私密反馈须单独授权：处理员看不到，补授权后可见', async function () {
      const created = await service.createFeedback(alice, {
        type: 'bug', title: '私密反馈测试', description: '私密内容用于验证单独授权', pagePath: '/?main=home', visibility: 'private',
      }, []);
      const id = created.id;
      // agent1 只有处理员角色，不含 feedback.read_private
      const listBefore = await service.adminList(agent1, {});
      assert.ok(!listBefore.items.some(function (i) { return String(i.id) === String(id); }),
        '无私密权限时列表不应出现私密反馈');
      await assert.rejects(function () { return service.adminDetail(id, agent1); }, /不存在|无权/);

      await grantRoles(pool, 'agent1', ['role.feedback_private']);
      const privateActor = service.actorFromGrants('agent1', GRANTS.agent.concat(['feedback.read_private']));
      const listAfter = await service.adminList(privateActor, {});
      assert.ok(listAfter.items.some(function (i) { return String(i.id) === String(id); }),
        '补授私密查看后应能看到私密反馈');
      const detail = await service.adminDetail(id, privateActor);
      assert.strictEqual(String(detail.feedback.id), String(id));
    });

    await test('处理员列表看不到他人负责的反馈，主管可以', async function () {
      const mine = await service.adminList(agent1, {});
      const all = await service.adminList(supervisor, {});
      assert.ok(all.total >= mine.total, '主管可见范围应不少于处理员');
      const list = mine.items.map(function (i) { return i.assigneeUsername || ''; });
      assert.ok(list.every(function (a) { return a === '' || a === 'agent1'; }),
        '处理员列表只应出现未分派与本人负责的反馈');
    });

    async function inTx(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const r = await fn(client);
        await client.query('COMMIT');
        return r;
      } catch (e) {
        await client.query('ROLLBACK').catch(function () {});
        throw e;
      } finally { client.release(); }
    }

    await test('按所见水位标记已处理：水位过期整笔拒绝，不半截处理', async function () {
      const id = await newFeedback('水位冲突');
      const first = await service.addComment(id, alice, '第一次补充', null);
      const second = await service.addComment(id, alice, '第二次补充', null);
      const fb = await store.getFeedback(pool, id);
      assert.strictEqual(String(fb.todoWatermark), String(second.id));

      // 用旧水位（第一次留言时看到的画面）提交 → 冲突
      await assert.rejects(
        function () { return inTx(function (c) { return todoSvc.completeTodo(c, id, agent1, first.id); }); },
        /又有新留言/
      );
      const afterFail = await store.getFeedback(pool, id);
      assert.strictEqual(afterFail.todoState, 'pending', '冲突后待办状态必须保持原样');
      assert.strictEqual(String(afterFail.todoWatermark), String(second.id), '冲突不得改动水位');

      // 用最新水位提交 → 成功
      await inTx(function (c) { return todoSvc.completeTodo(c, id, agent1, second.id); });
      const done = await store.getFeedback(pool, id);
      assert.strictEqual(done.todoState, 'done');
    });

    await test('改派后旧收件人的提醒失效，新负责人收到本轮提醒', async function () {
      const id = await newFeedback('改派收敛');
      const before = await notificationRows(id);
      assert.strictEqual(before.length, 1, '提交后应有一条待领提醒');
      assert.strictEqual(before[0].recipientUsername, 'agent1');

      await inTx(function (c) { return todoSvc.assignTo(c, id, 'agent2', supervisor); });
      const rows = await notificationRows(id);
      const invalidated = await pool.query(
        `SELECT count(*)::int AS c FROM public.notifications
          WHERE feedback_id=$1 AND target_kind='feedback' AND invalidated_at IS NOT NULL`, [id]);
      assert.ok(invalidated.rows[0].c >= 1, '旧提醒应被失效');
      const live = rows.filter(function (r) { return r.status === 'delivered'; });
      assert.ok(live.some(function (r) { return r.recipientUsername === 'agent2'; }), '新负责人应收到提醒');
      const agent1Live = await pool.query(
        `SELECT count(*)::int AS c FROM public.notification_recipients r
           JOIN public.notifications n ON n.id = r.notification_id
          WHERE n.feedback_id=$1 AND r.recipient_username='agent1' AND n.invalidated_at IS NULL`,
        [id]);
      assert.strictEqual(agent1Live.rows[0].c, 0, '旧负责人不应再持有有效提醒');
    });

    await test('隐藏留言后待处理水位回退到最后一条有效留言', async function () {
      const id = await newFeedback('隐藏重算');
      const c1 = await service.addComment(id, alice, '有效留言', null);
      const c2 = await service.addComment(id, alice, '违规留言', null);
      let fb = await store.getFeedback(pool, id);
      assert.strictEqual(String(fb.todoWatermark), String(c2.id));

      await service.moderateComment(id, c2.id, service.actorFromGrants('sup1', GRANTS.contentManager), 'hide', '测试隐藏');
      fb = await store.getFeedback(pool, id);
      assert.strictEqual(String(fb.todoWatermark), String(c1.id), '水位应回退到最后一条有效留言');
    });

    await test('提交人撤回后待办关闭且提醒失效', async function () {
      const id = await newFeedback('撤回收敛');
      const fb = await store.getFeedback(pool, id);
      await service.withdraw(id, alice, fb.revision);
      const after = await store.getFeedback(pool, id);
      assert.strictEqual(after.todoState, 'done', '撤回后待办应关闭');
      const live = await pool.query(
        `SELECT count(*)::int AS c FROM public.notifications
          WHERE feedback_id=$1 AND invalidated_at IS NULL`, [id]);
      assert.strictEqual(live.rows[0].c, 0, '撤回后不应留有有效提醒');
    });

    await test('#232 unhandled 只统计未处理(new)反馈，终态与残留待办不污染计数与积压', async function () {
      const beforeCount = await todoSvc.todoCount(supervisor);
      const idNew = await newFeedback('仅未处理计入提醒');
      const idInProg = await newFeedback('进行中不计入未处理');
      const idDeclined = await newFeedback('终态同步关待办');
      const idLegacyImpl = await newFeedback('历史已实施但todo_state残留pending');

      const contentMgr = service.actorFromGrants('sup1', ['feedback.read', 'feedback.handle', 'feedback.assign', 'feedback.update_status', 'feedback.moderate', 'feedback.release']);
      const fbInProg = await store.getFeedback(pool, idInProg);
      await service.adminUpdate(idInProg, contentMgr, { expectedRevision: fbInProg.revision, status: 'in_progress' });

      const fbDeclined = await store.getFeedback(pool, idDeclined);
      await service.adminUpdate(idDeclined, contentMgr, { expectedRevision: fbDeclined.revision, status: 'declined', reason: '测试不采纳关闭待办' });
      const afterDeclined = await store.getFeedback(pool, idDeclined);
      assert.strictEqual(afterDeclined.todoState, 'done', '后台更新为终态 declined 时必须同步关闭 todo_state');

      // 模拟生产历史遗留数据：status='implemented' 但 todo_state 仍是 'pending'
      await pool.query(
        `UPDATE public.feedbacks
            SET status='implemented', implemented_version='0.9.6.32',
                implemented_release_sha='63ebd8c52bb32cdd5619cb1e7162922ab588d973',
                todo_state='pending'
          WHERE id=$1`,
        [idLegacyImpl]
      );

      const afterCount = await todoSvc.todoCount(supervisor);
      assert.strictEqual(
        afterCount.unhandled - beforeCount.unhandled, 1,
        'unhandled 增量必须严格等于 1（仅 idNew；in_progress/declined/implemented 均不计入）'
      );
      assert.strictEqual(
        afterCount.total - beforeCount.total, 2,
        'todo total 增量必须排除已终态与历史残留 implemented（仅 idNew + idInProg）'
      );

      const backlog = await todoSvc.backlog(supervisor);
      const backlogTotal = backlog.reduce(function (sum, row) { return sum + Number(row.total || 0); }, 0);
      assert.strictEqual(backlogTotal, afterCount.total, '积压统计总数必须同样排除终态与撤回记录');
      assert.ok(idNew, '校验用未处理反馈已创建');
    });

    if (prevTodoNotify === undefined) delete process.env.FEEDBACK_TODO_NOTIFY_ENABLED;
    else process.env.FEEDBACK_TODO_NOTIFY_ENABLED = prevTodoNotify;

    const failed = failures.length;
    console.log('\n通过 ' + pass + ' / 失败 ' + fail);
    if (failed) failures.forEach(function (f) { console.log(' - ' + f); });
    await pool.end().catch(function () {});
    process.exitCode = failed ? 1 : 0;
  } catch (e) {
    console.error('反馈待办测试异常：', e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n') : e);
    process.exitCode = 1;
  } finally {
    try { await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1', [tmpDb]); } catch (e) {}
    try { await admin.query('DROP DATABASE IF EXISTS ' + tmpDb); } catch (e) {}
    await admin.end().catch(function () {});
  }
})();

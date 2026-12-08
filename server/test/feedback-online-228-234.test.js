'use strict';
/**
 * 线上反馈 #228–#234 跨层接缝回归测试（纯内存 Express + 真实 client.js + 真实 admin.html/CSS/弹窗，零数据库）：
 *   #228：在线课程基本信息设置默认收起、支持展开/收起、保存后自动收起并刷新摘要条；
 *   #229：套利审核已自动审核，侧栏与总览不拉取也不显示人工待审角标与速办卡；
 *   #230：反馈筛选栏及全站同类自定义下拉箭头 <select> 计算样式保留右侧安全留白（paddingRight >= 28px）防压字；
 *   #231：社群会员角标严格只统计需审批批次待核对人数（0 则隐藏），审批通过后无需刷新整页立即同步归零；
 *   #232：用户反馈角标与总览提醒只计未处理反馈（unhandled），忽略残留 todo_state=pending 的已实施记录，且保存变态后实时更新；
 *   #233：自动任务「测试告警邮件」移入底部默认折叠低频工具区，并经真实 projectConfirm 二次确认防误触；
 *   #234：自动任务分类标签栏（.admin-jobs-tabbar / .admin-segmented）高对比醒目样式、role="tab"/aria-selected 联动。
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {
  TOXIC_FIXTURES,
  withExpressBridge,
  bootFrontendEnv,
  userEvents,
  assertSettledUI,
} = require('./helpers/regression-harness');

const ROOT = path.join(__dirname, '..', '..');

const ALL_ADMIN_PERMS = [
  'system.overview_read',
  'access.manage',
  'holdings_review.handle',
  'holdings_review.assign',
  'course.admin_all',
  'course.manage',
  'course.grade',
  'feedback.read',
  'feedback.handle',
  'feedback.assign',
  'feedback.update_status',
  'arbitrage.read',
  'arbitrage.review',
  'jobs.read',
  'jobs.run',
  'jobs.alerts',
  'audit.read',
];

function tick(ms = 12) {
  return new Promise((r) => setTimeout(r, ms));
}

async function settle(times = 4) {
  for (let i = 0; i < times; i += 1) await tick(15);
}

async function waitForBoot(env) {
  for (let i = 0; i < 60; i += 1) {
    if (env.window.__adminBootReady && env.document.querySelector('#view-overview .admin-metric-strip')) {
      break;
    }
    await tick(15);
  }
  await settle(2);
}

function registerBaseAdminMocks(app, overrides = {}) {
  const crossUtcDate = TOXIC_FIXTURES.PG_TIMESTAMPTZ_CROSS_UTC_DAY().toISOString();
  const state = Object.assign({
    arbPendingHits: 0,
    testEmailHits: 0,
    membershipPending: 1,
    membershipApproved: 20,
    feedbackUnhandled: 2,
    feedbackLegacyTodo: 22,
    courseTitle: '价值投资实战课',
    courseSummary: '系统拆解财报与估值',
    courseUpdatedPayloads: [],
  }, overrides);

  app.get('/api/me', (_req, res) => {
    res.json({
      username: 'owner_admin',
      nickname: '存在',
      role: 'admin',
      staff: true,
      accountIdentity: TOXIC_FIXTURES.HEX64_SUBJECT_ID,
      permissions: ALL_ADMIN_PERMS,
    });
  });

  app.get('/api/admin/overview', (_req, res) => {
    res.json({
      totalUsers: 120,
      todayNewUsers: 2,
      adminUsers: 1,
      disabledUsers: 0,
      totalAccounts: 68,
      totalAsset: 1000000,
    });
  });

  app.get('/api/admin/access/membership/batches', (_req, res) => {
    res.json({
      defaultRoleCode: 'custom.paid_member',
      defaultExpiresDate: '2028-01-31',
      list: [
        {
          id: '1',
          batch_code: 'BATCH2027',
          title: '2027年度付费社群会员登记',
          role_code: 'custom.paid_member',
          role_name: '付费会员',
          membership_expires_at: '2028-01-31T15:59:59.999Z',
          require_approval: true,
          max_uses: 200,
          claimed_count: state.membershipApproved + state.membershipPending,
          link_expires_at: '2027-01-01T07:14:23.459Z',
          is_active: true,
          config_version: '1',
          pending_count: state.membershipPending,
          approved_count: state.membershipApproved,
        },
        {
          id: '2',
          batch_code: 'DIRECT01',
          title: '单人免审激活码',
          role_code: 'custom.paid_member',
          role_name: '付费会员',
          membership_expires_at: '2027-01-31T15:59:59.999Z',
          require_approval: false,
          max_uses: 1,
          claimed_count: 1,
          link_expires_at: '2026-12-11T10:51:43.017Z',
          is_active: true,
          config_version: '1',
          // 即使免审批次异常返回非 0，也不应计入需审批提示
          pending_count: 5,
          approved_count: 1,
        },
      ],
    });
  });

  app.get('/api/admin/access/membership/claims', (_req, res) => {
    const list = state.membershipPending > 0 ? [{
      id: '21',
      batch_id: '1',
      batch_title: '2027年度付费社群会员登记',
      submitted_nickname: '待核群友甲',
      submitted_phone: '13800138000',
      username: 'member_new_21',
      registration_mode: 'new_user',
      status: 'pending',
      created_at: crossUtcDate,
      duplicate_phone_usernames: [],
    }] : [];
    res.json({ total: list.length, list });
  });

  app.post('/api/admin/access/membership/claims/approve', (req, res) => {
    const ids = (req.body && req.body.claimIds) || [];
    state.membershipPending = Math.max(0, state.membershipPending - ids.length);
    state.membershipApproved += ids.length;
    res.json({ approved: ids });
  });

  app.get('/api/admin/holdings-review/requests', (_req, res) => {
    res.json({ canHandle: true, canAssign: true, pendingCounts: { mine_pending: 0, unassigned_pending: 0 }, items: [] });
  });

  app.get('/api/admin/courses/homeworks', (_req, res) => {
    res.json({ counts: { submitted: 0, needs_revision: 0, passed: 0, total: 0 }, items: [] });
  });

  app.get('/api/admin/courses', (_req, res) => {
    res.json({
      capabilities: { adminAll: true, canManageAny: true, canGradeAny: true },
      items: [
        { id: 'c1', title: state.courseTitle, status: 'published', accessLevel: 'login', lessonCount: 2, canManage: true, canGrade: true },
        { id: 'c2', title: '可转债安全分析课', status: 'draft', accessLevel: 'paid_member', lessonCount: 0, canManage: true, canGrade: true },
      ],
    });
  });

  app.get('/api/admin/courses/:id', (req, res) => {
    const id = req.params.id;
    const isFirst = id === 'c1';
    res.json({
      course: {
        id,
        title: isFirst ? state.courseTitle : '可转债安全分析课',
        status: isFirst ? 'published' : 'draft',
        accessLevel: isFirst ? 'login' : 'paid_member',
        summary: isFirst ? state.courseSummary : '',
        showBilibiliLink: true,
      },
      chapters: isFirst ? [{
        id: 'ch1',
        title: '第一章 基础',
        lessons: [
          { id: 'ls1', chapterId: 'ch1', title: '第1节 估值框架', status: 'published', assignmentMode: 'none' },
          { id: 'ls2', chapterId: 'ch1', title: '第2节 安全边际', status: 'published', assignmentMode: 'none' },
        ],
      }] : [],
      staff: [],
      enrollments: [],
    });
  });

  app.patch('/api/admin/courses/:id', (req, res) => {
    state.courseUpdatedPayloads.push(req.body);
    if (req.body && req.body.title) state.courseTitle = req.body.title;
    if (req.body && req.body.summary !== undefined) state.courseSummary = req.body.summary;
    res.json({ ok: true });
  });

  app.get('/api/admin/feedback/todo-count', (_req, res) => {
    res.json({
      mine: 0,
      unassigned: state.feedbackLegacyTodo + state.feedbackUnhandled,
      total: state.feedbackLegacyTodo + state.feedbackUnhandled,
      unhandled: state.feedbackUnhandled,
    });
  });

  app.get('/api/admin/feedback', (_req, res) => {
    res.json({
      total: 1,
      items: [{
        id: 230,
        type: 'bug',
        title: 'UI异常样本',
        status: state.feedbackUnhandled > 0 ? 'new' : 'accepted',
        todoState: 'pending',
        assigneeUsername: '',
        nickname: '存在',
        visibility: 'public',
        moderation: 'normal',
        commentCount: 0,
        createdAt: crossUtcDate,
      }],
    });
  });

  app.get('/api/admin/feedback/:id', (req, res) => {
    res.json({
      permissions: { handle: true, assign: true },
      feedback: {
        id: Number(req.params.id),
        type: 'bug',
        status: 'new',
        moderation: 'normal',
        title: 'UI异常样本',
        description: '下拉框箭头与文字重叠',
        nickname: '存在',
        revision: 1,
        todoState: 'pending',
        todoWatermark: '0',
        todoRound: 1,
        createdAt: crossUtcDate,
      },
      comments: [],
      events: [],
    });
  });

  app.patch('/api/admin/feedback/:id', (req, res) => {
    if (req.body && req.body.status && req.body.status !== 'new') {
      state.feedbackUnhandled = 0;
    }
    res.json({ id: req.params.id, revision: 2 });
  });

  app.get('/api/admin/arbitrage/candidates', (req, res) => {
    if (String(req.query.status || '') === 'pending') state.arbPendingHits += 1;
    res.json({ total: 88, rows: [] });
  });

  app.get('/api/admin/jobs/overview', (_req, res) => {
    res.json({
      counts: [{ status: 'succeeded', count: 17 }],
      alerts: [{ status: 'sent', count: 3 }],
      health: { emailConfigured: true },
      workers: [{ role: 'worker', status: 'online', last_seen_at: crossUtcDate }],
    });
  });

  app.get('/api/admin/jobs/slots', (_req, res) => {
    res.json({
      list: [{
        slot_id: 101,
        job_code: 'cn_stock_eod_sync',
        scheduled_for: crossUtcDate,
        status: 'succeeded',
        attempt_count: 1,
        max_attempts: 4,
        data_as_of: '2026-12-07',
      }],
    });
  });

  app.get('/api/admin/jobs', (_req, res) => {
    res.json({ recent: [] });
  });

  app.get('/api/admin/jobs/notifications', (_req, res) => {
    res.json({ list: [] });
  });

  app.post('/api/admin/jobs/alert-email/test', (_req, res) => {
    state.testEmailHits += 1;
    res.json({ ok: true });
  });

  app.get('/api/admin/audit', (_req, res) => {
    res.json({ modules: ['system'], list: [] });
  });

  return state;
}

(async () => {
  let passed = 0;
  let failed = 0;
  async function runCase(name, fn) {
    try {
      await fn();
      console.log('  ✓ ' + name);
      passed += 1;
    } catch (err) {
      console.error('  ✗ ' + name);
      console.error('   ', err && err.stack ? err.stack : err);
      failed += 1;
    }
  }

  console.log('=== 线上反馈 #228–#234 跨层接缝回归测试 ===');

  await runCase('FB228 在线课程基本设置默认收起、可展开编辑、保存后自动收起并聚焦章节与课时', async () => {
    let serverState;
    await withExpressBridge((app) => {
      serverState = registerBaseAdminMocks(app);
    }, async (bridge) => {
      const env = bootFrontendEnv({
        rootDir: ROOT,
        htmlPath: 'public/admin.html',
        url: bridge.baseUrl + '/admin.html?view=courses',
        fetch: bridge.fetch,
      });
      try {
        await waitForBoot(env);
        const { document: doc, window: win } = env;
        const toggleBtn = doc.querySelector('[data-acrs-act="toggle-course-settings"]');
        const body = doc.getElementById('acrs-course-settings-body');
        assert.ok(toggleBtn && body, '必须渲染课程设置展开/收起按钮与设置容器');
        assert.strictEqual(body.hidden, true, '已有课程首次进入时，基本设置表单必须默认收起');
        assert.strictEqual(win.getComputedStyle(body).display, 'none', '收起态设置容器计算样式必须为 none');
        assert.strictEqual(toggleBtn.getAttribute('aria-expanded'), 'false');
        assert.ok(toggleBtn.textContent.includes('展开课程设置'));
        assert.ok(doc.querySelector('.crs-node-course-title').textContent.includes('价值投资实战课'), '收起态仍须展示课程摘要横条');

        // 展开课程设置 -> 修改标题 -> 点击保存 -> 自动收起且摘要更新
        userEvents.click(win, toggleBtn);
        await settle(2);
        const bodyOpen = doc.getElementById('acrs-course-settings-body');
        assert.strictEqual(bodyOpen.hidden, false, '点击展开后设置表单必须可见');
        assert.strictEqual(doc.querySelector('[data-acrs-act="toggle-course-settings"]').getAttribute('aria-expanded'), 'true');
        const titleInput = doc.getElementById('acrs-course-title');
        userEvents.typeInput(win, titleInput, '价值投资进阶实战');
        userEvents.click(win, doc.querySelector('[data-acrs-act="save-course"]'));
        await settle(5);

        assert.strictEqual(serverState.courseUpdatedPayloads.length, 1, '保存必须通过真实 PUT /api/admin/courses/:id 提交');
        assert.strictEqual(serverState.courseUpdatedPayloads[0].title, '价值投资进阶实战');
        assert.strictEqual(doc.getElementById('acrs-course-settings-body').hidden, true, '保存成功后课程设置必须自动收起');
        assert.ok(doc.querySelector('.crs-node-course-title').textContent.includes('价值投资进阶实战'), '摘要横条须立即显示新标题');

        // 展开后切到另一门课程：新课程默认保持收起
        userEvents.click(win, doc.querySelector('[data-acrs-act="toggle-course-settings"]'));
        await settle(1);
        assert.strictEqual(doc.getElementById('acrs-course-settings-body').hidden, false);
        userEvents.click(win, doc.querySelector('[data-acrs-act="select-course"][data-course-id="c2"]'));
        await settle(4);
        assert.strictEqual(doc.getElementById('acrs-course-settings-body').hidden, true, '切换课程后设置卡片须恢复默认收起');

        assertSettledUI(env, { rootSelector: '#view-courses' });
      } finally {
        env.close();
      }
    });
  });

  await runCase('FB229/FB231/FB232 套利零人工待审提示 + 会员审批后角标实时清零 + 反馈仅提醒未处理', async () => {
    let serverState;
    await withExpressBridge((app) => {
      serverState = registerBaseAdminMocks(app, {
        membershipPending: 1,
        feedbackUnhandled: 2,
        feedbackLegacyTodo: 22,
      });
    }, async (bridge) => {
      const env = bootFrontendEnv({
        rootDir: ROOT,
        htmlPath: 'public/admin.html',
        url: bridge.baseUrl + '/admin.html',
        fetch: bridge.fetch,
      });
      try {
        await waitForBoot(env);
        const { document: doc, window: win } = env;

        // #229：套利已自动审核，零待审请求、无侧栏角标、无总览速办卡
        assert.strictEqual(serverState.arbPendingHits, 0, '#229 不应再请求套利 pending 待审计数');
        const arbBadge = doc.querySelector('[data-menu-badge="arbitrage"]');
        assert.strictEqual(arbBadge.hidden, true, '#229 侧栏套利审核角标必须隐藏');
        assert.strictEqual(doc.querySelector('.admin-todo-card[data-arg1="arbitrage"]'), null, '#229 总览不得出现套利待审速办卡');

        // #231：社群会员只计需审批批次 pending=1（忽略免审批次的脏 pending=5）
        const msBadge = doc.querySelector('[data-menu-badge="membership"]');
        assert.strictEqual(msBadge.hidden, false);
        assert.strictEqual(msBadge.textContent, '1', '#231 仅统计需审批批次的待核对会员');

        // #232：用户反馈只提醒 unhandled=2，而非 legacy todo 24
        const fbBadge = doc.querySelector('[data-menu-badge="feedback"]');
        assert.strictEqual(fbBadge.hidden, false);
        assert.strictEqual(fbBadge.textContent, '2', '#232 侧栏用户反馈角标必须只显示未处理数 2，而非 24');
        const fbCard = doc.querySelector('.admin-todo-card[data-arg1="feedback"]');
        assert.ok(fbCard && fbCard.querySelector('.admin-todo-num').textContent.trim() === '2');

        // #231 实时联动：进入社群会员点击通过 -> 无需刷新整页，左侧角标立即隐藏
        userEvents.click(win, doc.querySelector('.admin-menu-item[data-view="membership"]'));
        await settle(4);
        const approveBtn = doc.querySelector('[data-ms-act="approve-one"]');
        assert.ok(approveBtn, '应渲染待审批记录的通过按钮');
        userEvents.click(win, approveBtn);
        await settle(5);
        assert.strictEqual(serverState.membershipPending, 0);
        assert.strictEqual(doc.querySelector('[data-menu-badge="membership"]').hidden, true, '#231 审批清零后侧栏会员角标必须立即隐藏');
        assert.strictEqual(doc.querySelector('[data-menu-badge="membership"]').textContent, '');

        // #232 实时联动：回总览点用户反馈速办卡直达 status=new，处理保存为 accepted 后，即使旧待办仍有 22，未处理角标必须立即隐藏
        userEvents.click(win, doc.querySelector('.admin-menu-item[data-view="overview"]'));
        await settle(4);
        userEvents.click(win, doc.querySelector('.admin-todo-card[data-arg1="feedback"]'));
        await settle(4);
        assert.strictEqual(doc.getElementById('fba-status').value, 'new');
        userEvents.click(win, doc.querySelector('[data-fbadmin-act="detail"]'));
        await settle(4);
        userEvents.selectOption(win, doc.getElementById('fba-form-status'), 'accepted');
        userEvents.click(win, doc.querySelector('[data-fbadmin-act="save"]'));
        await settle(5);
        assert.strictEqual(doc.querySelector('[data-menu-badge="feedback"]').hidden, true, '#232 无未处理反馈后侧栏反馈角标必须立即隐藏');

        assertSettledUI(env);
      } finally {
        env.close();
      }
    });
  });

  await runCase('FB230/FB233/FB234 筛选下拉防压字 + 测试告警邮件折叠二次确认 + 自动任务分类标签醒目化', async () => {
    let serverState;
    await withExpressBridge((app) => {
      serverState = registerBaseAdminMocks(app);
    }, async (bridge) => {
      const env = bootFrontendEnv({
        rootDir: ROOT,
        htmlPath: 'public/admin.html',
        url: bridge.baseUrl + '/admin.html?view=feedback',
        fetch: bridge.fetch,
      });
      try {
        await waitForBoot(env);
        const { document: doc, window: win } = env;

        // #230：检查反馈管理顶部 .filter-bar select 的真实计算 paddingRight，且真实点击选择不丢失
        const statusSel = doc.getElementById('fba-status');
        const typeSel = doc.getElementById('fba-type');
        const todoSel = doc.getElementById('fba-todo');
        assert.ok(statusSel && typeSel && todoSel, '反馈筛选栏 3 个下拉框必须存在');
        [statusSel, typeSel, todoSel].forEach((sel) => {
          const pr = parseFloat(win.getComputedStyle(sel).paddingRight || '0');
          assert.ok(pr >= 28, `#230 下拉框 #${sel.id} 右内边距须 >=28px 避免箭头压字，实际=${pr}px`);
        });
        userEvents.selectOption(win, statusSel, 'new');
        assert.strictEqual(statusSel.value, 'new');

        // #230 同类横查：直接验证所有同类自定义箭头 select 样式表在真实 DOM 下计算 paddingRight >= 28px
        const extraCssFiles = [
          'public/css/bond-redemption.css',
          'public/css/bond-safety.css',
          'public/css/stock-analysis.css',
        ];
        extraCssFiles.forEach((rel) => {
          const st = doc.createElement('style');
          st.textContent = fs.readFileSync(path.join(ROOT, rel), 'utf8');
          doc.head.appendChild(st);
        });
        const probeWrap = doc.createElement('div');
        probeWrap.innerHTML =
          '<div class="fb-toolbar"><select id="p-fb"><option>全部</option></select></div>' +
          '<div class="bond-redemption-toolbar"><select id="p-br"><option>全部</option></select></div>' +
          '<div class="bond-safety-toolbar"><select id="p-bs"><option>全部</option></select></div>' +
          '<div class="bond-list-toolbar"><select id="p-bl"><option>全部</option></select></div>' +
          '<div class="stock-analysis-statements-controls"><select id="p-sa"><option>全部</option></select></div>';
        doc.body.appendChild(probeWrap);
        ['p-fb', 'p-br', 'p-bs', 'p-bl', 'p-sa'].forEach((id) => {
          const cs = win.getComputedStyle(doc.getElementById(id));
          const pr = parseFloat(cs.paddingRight || '0');
          assert.ok(pr >= 28, `#230 同类下拉框 #${id} 右内边距须 >=28px，实际=${pr}px`);
          assert.ok(String(cs.backgroundImage || '').includes('chevron-down.svg'), `#230 同类下拉框 #${id} 自定义箭头不得被 background 简写抹除`);
        });
        probeWrap.remove();

        // 切入自动任务视图验收 #233 与 #234
        userEvents.click(win, doc.querySelector('.admin-menu-item[data-view="jobs"]'));
        await settle(5);
        const jobsView = doc.getElementById('view-jobs');

        // #233：顶部主操作栏绝不能出现「测试告警邮件」，按钮位于底部默认折叠 <details id="job-lowfreq-tools">
        const topFilterBar = jobsView.querySelector('.filter-bar');
        assert.ok(!topFilterBar.querySelector('[data-act="testJobAlertEmail"]'), '#233 测试告警邮件按钮必须移出顶部高频操作栏');
        const lowFreqBox = doc.getElementById('job-lowfreq-tools');
        assert.ok(lowFreqBox && lowFreqBox.tagName === 'DETAILS', '#233 必须提供底部折叠低频工具面板');
        assert.strictEqual(lowFreqBox.open, false, '#233 低频运维工具面板默认必须折叠');
        const testEmailBtn = lowFreqBox.querySelector('[data-act="testJobAlertEmail"]');
        assert.ok(testEmailBtn, '#233 折叠面板内应保留测试告警邮件入口');

        // #233 真实 projectConfirm 二次确认：取消不发请求，确认后才发请求
        lowFreqBox.open = true;
        userEvents.click(win, testEmailBtn);
        await settle(2);
        const dialogOverlay = doc.getElementById('project-dialog');
        assert.ok(dialogOverlay && dialogOverlay.classList.contains('show'), '#233 点击测试告警邮件必须弹出真实确认弹窗');
        const cancelBtn = doc.getElementById('project-dialog-cancel');
        assert.ok(cancelBtn, '#233 确认弹窗应有取消按钮');
        userEvents.click(win, cancelBtn);
        await settle(3);
        assert.strictEqual(serverState.testEmailHits, 0, '#233 取消二次确认后绝不能发出测试邮件');

        userEvents.click(win, testEmailBtn);
        await settle(2);
        const okBtn = doc.getElementById('project-dialog-confirm');
        assert.ok(okBtn, '#233 确认弹窗应有确认发送按钮');
        userEvents.click(win, okBtn);
        await settle(4);
        assert.strictEqual(serverState.testEmailHits, 1, '#233 确认发送后应调用真实 /api/admin/jobs/alert-email/test');

        // #234：自动任务四项分类标签栏醒目容器、role="tab"/aria-selected 联动与计算样式验证
        const tabbar = jobsView.querySelector('.admin-jobs-tabbar .admin-segmented');
        assert.ok(tabbar, '#234 自动任务必须具备醒目分类标签容器');
        const tabs = Array.from(tabbar.querySelectorAll('[data-jobs-tab]'));
        assert.strictEqual(tabs.length, 4);
        assert.strictEqual(tabs[0].getAttribute('role'), 'tab');
        assert.strictEqual(tabs[0].getAttribute('aria-selected'), 'true');
        assert.strictEqual(tabs[1].getAttribute('aria-selected'), 'false');
        const activeCs = win.getComputedStyle(tabs[0]);
        assert.ok(parseFloat(activeCs.fontSize || '0') >= 13, '#234 分类标签字号须 >=13px');
        assert.ok(parseFloat(activeCs.minHeight || '0') >= 30, '#234 分类标签最小高度须 >=30px');
        assert.notStrictEqual(activeCs.backgroundColor, win.getComputedStyle(tabbar).backgroundColor, '#234 激活态背景须与托盘背景清晰区分');

        userEvents.click(win, tabs[1]);
        await settle(2);
        assert.strictEqual(tabs[0].getAttribute('aria-selected'), 'false');
        assert.strictEqual(tabs[1].getAttribute('aria-selected'), 'true');
        assert.strictEqual(doc.querySelector('[data-jobs-panel="alerts"]').hidden, false);

        assertSettledUI(env, { rootSelector: '#view-jobs' });
      } finally {
        env.close();
      }
    });
  });

  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed ? 1 : 0);
})();

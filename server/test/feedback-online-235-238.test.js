// @test-tier: pure
'use strict';

// ========== 线上反馈 #235–#238 跨层接缝与毒性边界回归测试（2026-12-08） ==========
// 严格遵循 .agents/skills/site-regression-test/SKILL.md：
// 1) #235：真实 Express 路由 POST /api/admin/courses/video-meta -> adminCourseService -> courseRules
//          与前端 client.js -> CoursesApi -> AdminCoursesPresenter -> AdminCoursesView 联调；
// 2) #236：章节编辑按钮 -> 真实 admin.js 风格 openAdminModal -> PATCH /chapters/:chapterId -> 回刷目录；
// 3) #237：前台课程大厅与学习页真实 DOM 结构 + 真实 courses.css 计算样式（徽标/标题间距与底栏两端对齐）；
// 4) #238：存在小站同步产物 vendor/cunzaimarkdown/reader.iife.min.js + core.cjs + CourseEditor.renderMarkdown
//          验证纯 NBSP 空加粗 **\u00A0** 剥离、边界 NBSP 加粗修复、合法分割线与行内代码保留。
const assert = require('assert');
const {
  TOXIC_FIXTURES,
  withExpressBridge,
  bootFrontendEnv,
  userEvents,
  assertSettledUI,
} = require('./helpers/regression-harness');

const courseRules = require('../domain/courseRules');
const adminCourseService = require('../application/adminCourseService');
const { MdRoundtrip } = require('../../public/vendor/cunzaimarkdown/core.cjs');

async function waitFor(predicate, timeoutMs = 2500, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('等待异步状态超时：' + label);
}

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log('  [PASS] ' + name);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.log('  [FAIL] ' + name + ' :: ' + (err && err.stack ? err.stack.split('\n').slice(0, 5).join(' | ') : err));
  }
}

async function main() {
  await check('#235 领域纯函数：B 站时长格式化与多 P pagelist 解析边界（含 0/负数/溢出/多集）', async () => {
    assert.strictEqual(courseRules.formatVideoDuration(2976), '49:36');
    assert.strictEqual(courseRules.formatVideoDuration(65), '01:05');
    assert.strictEqual(courseRules.formatVideoDuration(3665), '1:01:05');
    assert.strictEqual(courseRules.formatVideoDuration(0), '');
    assert.strictEqual(courseRules.formatVideoDuration(-12), '');
    assert.strictEqual(courseRules.formatVideoDuration(Number.NaN), '');
    assert.strictEqual(courseRules.formatVideoDuration(9999999), '');

    const pagelist = {
      code: 0,
      data: [
        { page: 1, part: '区分投资与投机', duration: 2976 },
        { page: 2, part: '第二集 复利拆解', duration: 3665 },
      ],
    };
    const p1 = courseRules.extractBilibiliPagelistDuration(pagelist, 1);
    assert.strictEqual(p1.ok, true);
    assert.strictEqual(p1.durationLabel, '49:36');
    assert.strictEqual(p1.pageCount, 2);

    const p2 = courseRules.extractBilibiliPagelistDuration(pagelist, 2);
    assert.strictEqual(p2.ok, true);
    assert.strictEqual(p2.durationLabel, '1:01:05');

    const miss = courseRules.extractBilibiliPagelistDuration(pagelist, 9);
    assert.strictEqual(miss.ok, false);
    assert.strictEqual(miss.durationLabel, '');

    const bad = courseRules.extractBilibiliPagelistDuration({ code: -412, data: [] }, 1);
    assert.strictEqual(bad.ok, false);
  });

  await check('#235 + #236 全链路：真实 Express 路由 + 真实 openAdminModal 自动读取时长、手动覆盖与章节编辑', async () => {
    const patchChapterCalls = [];
    const createLessonCalls = [];
    const chapterBigId = TOXIC_FIXTURES.UNSAFE_NUMERIC_STRING_ID;
    let currentChapters = [
      {
        id: chapterBigId,
        title: '投资系列课程第一课',
        status: 'published',
        sortOrder: 1,
        lessons: [],
      },
    ];

    adminCourseService.setVideoMetaFetcher(async (bvid) => {
      if (bvid === 'BV1RaCczHEKJ') {
        return {
          payload: {
            code: 0,
            data: [
              { page: 1, part: '区分投资与投机', duration: 2976 },
              { page: 2, part: '第二集', duration: 3665 },
            ],
          },
        };
      }
      return { payload: { code: -404, data: [] } };
    });

    try {
      await withExpressBridge((app) => {
        app.use((req, _res, next) => {
          const role = req.headers['x-test-role'] || 'manager';
          if (role === 'grader_only') {
            req.authUser = {
              username: 'ta_only',
              subject_identity: TOXIC_FIXTURES.HEX64_SUBJECT_ID,
              grantedPermissions: new Set(['course.grade']),
            };
          } else {
            req.authUser = {
              username: 'owner_mgr',
              subject_identity: TOXIC_FIXTURES.HEX64_SUBJECT_ID,
              grantedPermissions: new Set(['course.admin_all', 'course.manage', 'course.grade']),
            };
          }
          next();
        });

        app.post('/api/admin/courses/video-meta', async (req, res) => {
          try {
            const data = await adminCourseService.resolveBilibiliVideoMeta(req.authUser, req.body || {});
            res.json(data);
          } catch (err) {
            res.status(err.status || 500).json({ error: err.message, code: err.code });
          }
        });

        app.get('/api/admin/courses', (_req, res) => {
          res.json({
            capabilities: { adminAll: true, canManageAny: true, canGradeAny: true },
            items: [{
              id: '101', title: '投资系列课程', summary: '第一季',
              accessLevel: 'paid_member', status: 'published', lessonCount: 0,
              canManage: true, canGrade: true,
            }],
          });
        });

        app.get('/api/admin/courses/101', (_req, res) => {
          res.json({
            course: {
              id: '101', title: '投资系列课程', summary: '第一季',
              accessLevel: 'paid_member', status: 'published', showBilibiliLink: true,
            },
            chapters: currentChapters,
            staff: [],
            enrollments: [],
          });
        });

        app.patch('/api/admin/courses/101/chapters/:chapterId', (req, res) => {
          patchChapterCalls.push({ chapterId: req.params.chapterId, body: req.body });
          const ch = currentChapters.find((c) => c.id === String(req.params.chapterId));
          if (!ch) return res.status(404).json({ error: '章节不存在' });
          if (req.body.title !== undefined) ch.title = String(req.body.title).trim();
          if (req.body.status !== undefined) ch.status = req.body.status;
          if (req.body.sortOrder !== undefined) ch.sortOrder = Number(req.body.sortOrder) || 0;
          return res.json({ chapter: ch });
        });

        app.post('/api/admin/courses/101/lessons', (req, res) => {
          createLessonCalls.push(req.body);
          res.status(201).json({ lesson: Object.assign({ id: '301' }, req.body) });
        });
      }, async (bridge) => {
        // 1) 后端越权与恶意域名负向契约校验
        const denyRes = await bridge.fetch('/api/admin/courses/video-meta', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-test-role': 'grader_only' },
          body: JSON.stringify({ videoInput: 'BV1RaCczHEKJ' }),
        });
        assert.strictEqual(denyRes.status, 403, '纯助教不得调用视频元数据解析接口');

        const ssrfRes = await bridge.fetch('/api/admin/courses/video-meta', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ videoInput: 'https://127.0.0.1/video/BV1RaCczHEKJ' }),
        });
        assert.strictEqual(ssrfRes.status, 400, '非法域名必须被白名单拒绝');

        // 2) 前端全链路（含真实 admin-modal 结构与零桩 openAdminModal）
        const html = `
          <!DOCTYPE html><html lang="zh-CN"><head></head><body>
          <div id="admin-shell">
            <section id="view-courses"></section>
          </div>
          <div id="admin-modal" class="modal-backdrop">
            <div class="modal-dialog" id="admin-modal-dialog">
              <div class="modal-header"><h3 id="admin-modal-title"></h3></div>
              <div class="modal-body" id="admin-modal-body"></div>
              <div class="modal-footer" id="admin-modal-actions"></div>
            </div>
          </div>
          </body></html>
        `;
        const env = bootFrontendEnv({
          fetch: bridge.fetch,
          html,
          url: bridge.baseUrl + '/admin.html?view=courses',
          styles: ['css/courses.css'],
          globals: {
            api: (p) => p,
            showToast: (m) => { env.window.__lastToast = m; },
            escapeHtml: (s) => String(s == null ? '' : s)
              .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
          },
          scripts: [
            'js/api/client.js',
            'shared/course-editor-adapter.js',
            'js/api/courses-api.js',
            'js/presenters/admin-courses-presenter.js',
            'js/views/admin-courses-view.js',
          ],
        });
        const win = env.window;
        const doc = env.document;

        win.openAdminModal = function (title, bodyHtml, actionsHtml) {
          doc.getElementById('admin-modal-title').textContent = title;
          doc.getElementById('admin-modal-body').innerHTML = bodyHtml;
          doc.getElementById('admin-modal-actions').innerHTML = actionsHtml || '';
          doc.getElementById('admin-modal').classList.add('open');
        };
        win.closeAdminModal = function () {
          doc.getElementById('admin-modal').classList.remove('open');
        };

        win.renderAdminCourses();
        const root = doc.getElementById('view-courses');
        await waitFor(() => !!root.querySelector('[data-acrs-act="edit-chapter"]'), 2000, '章节编辑按钮渲染');

        // ---- 验证 #236：编辑章节按钮 -> 真实弹窗 -> 空标题拦截 -> 超长整数ID + 毒性标题提交保存 ----
        userEvents.click(win, root.querySelector('[data-acrs-act="edit-chapter"]'));
        assert.ok(doc.getElementById('admin-modal').classList.contains('open'), '点击编辑章节应打开弹窗');
        assert.strictEqual(doc.getElementById('admin-modal-title').textContent, '编辑章节');
        const chTitleInput = doc.getElementById('m-ch-title');
        const chStatusSel = doc.getElementById('m-ch-status');
        const chSortInput = doc.getElementById('m-ch-sort');
        assert.strictEqual(chTitleInput.value, '投资系列课程第一课');
        assert.strictEqual(chStatusSel.value, 'published');
        assert.strictEqual(chSortInput.value, '1');

        // 负向：纯空格标题拦截，不发 PATCH
        userEvents.typeInput(win, chTitleInput, '   ');
        userEvents.click(win, doc.getElementById('acrs-modal-confirm'));
        assert.strictEqual(patchChapterCalls.length, 0, '空章节标题不得发出 PATCH 请求');

        // 正向 + XSS 毒性字符 + 超 53 位精度整数 ID：修改标题、状态为 draft、排序为 5
        const toxicTitle = '第一章 <script>alert(1)</script> & 估值';
        userEvents.typeInput(win, chTitleInput, toxicTitle);
        userEvents.selectOption(win, chStatusSel, 'draft');
        userEvents.typeInput(win, chSortInput, '5');
        userEvents.click(win, doc.getElementById('acrs-modal-confirm'));

        await waitFor(() => patchChapterCalls.length === 1 && !root.querySelector('.crs-chapter-node-title').textContent.includes('投资系列课程第一课'), 2000, '章节更新回刷');
        assert.strictEqual(patchChapterCalls[0].chapterId, chapterBigId, '章节 ID 必须保持字符串原值不丢精度');
        assert.strictEqual(patchChapterCalls[0].body.title, toxicTitle);
        assert.strictEqual(patchChapterCalls[0].body.status, 'draft');
        assert.strictEqual(patchChapterCalls[0].body.sortOrder, 5);
        assert.strictEqual(root.querySelectorAll('script').length, 0, '毒性章节标题必须安全转义不得注入 script');
        assert.ok(root.querySelector(`[data-chapter-node="${chapterBigId}"]`).textContent.includes('草稿'), '非发布状态章节应回显状态徽标');

        // ---- 验证 #235：粘贴 B 站链接自动读取时长 + 分 P 切换联动 + 手填保护 + 点自动获取覆盖 ----
        userEvents.click(win, root.querySelector('[data-acrs-act="open-new-lesson"]'));
        await waitFor(() => !!root.querySelector('#acrs-ls-video'), 2000, '课时编辑表单渲染');

        const videoInputEl = root.querySelector('#acrs-ls-video');
        const pageInputEl = root.querySelector('#acrs-ls-page');
        const startInputEl = root.querySelector('#acrs-ls-start');
        const durInputEl = root.querySelector('#acrs-ls-dur');
        const durHintEl = root.querySelector('#acrs-ls-dur-hint');

        userEvents.typeInput(win, videoInputEl, 'https://www.bilibili.com/video/BV1RaCczHEKJ/?p=1&t=45');
        await waitFor(() => durInputEl.value === '49:36', 2000, '自动读取 B 站第 1 集时长 49:36');
        assert.strictEqual(startInputEl.value, '45', '应同步提取链接中的起播秒数 t=45');
        assert.ok(durHintEl.textContent.includes('49:36'), '状态提示应展示已自动读取的时长');

        // 切换分集序号为 2，自动更新为第 2 集时长 1:01:05
        userEvents.typeInput(win, pageInputEl, '2');
        await waitFor(() => durInputEl.value === '1:01:05', 2000, '切换分 P 自动读取第 2 集时长 1:01:05');

        // 教师手填自定义时长后，再触发链接 change 不覆盖手填值
        userEvents.typeInput(win, durInputEl, '25:00');
        userEvents.typeInput(win, videoInputEl, 'https://www.bilibili.com/video/BV1RaCczHEKJ/?p=1');
        await waitFor(() => durHintEl.textContent.includes('保留当前手填值'), 2000, '手填时长保护提示');
        assert.strictEqual(durInputEl.value, '25:00', '不得静默覆盖教师手动填写的时长');

        // 显式点击「自动获取」按钮可主动覆盖为真实 B 站时长
        userEvents.click(win, root.querySelector('[data-acrs-act="resolve-video-meta"]'));
        await waitFor(() => durInputEl.value === '49:36', 2000, '手动点自动获取覆盖时长');

        // 保存课时校验 payload 携带自动读取的时长，并等待保存完成回到课程目录
        userEvents.typeInput(win, root.querySelector('#acrs-ls-title'), '区分投资与投机');
        userEvents.click(win, root.querySelector('[data-acrs-act="save-lesson-page"]'));
        await waitFor(
          () => createLessonCalls.length === 1 && !win.AdminCoursesPresenter.state.saving && !win.AdminCoursesPresenter.state.lessonEditor && !!root.querySelector('[data-acrs-act="edit-chapter"]'),
          2000,
          '课时保存提交并回刷课程目录'
        );
        assert.strictEqual(createLessonCalls[0].videoDurationLabel, '49:36');

        assert.strictEqual(root.querySelectorAll('[style]').length, 0, '后台严禁生成内联 style');
        assert.strictEqual(root.querySelectorAll('[onclick]').length, 0, '后台严禁生成内联 onclick');
        assertSettledUI(env, { rootSelector: '#view-courses' });
        env.close();
      });
    } finally {
      adminCourseService.setVideoMetaFetcher(null);
    }
  });

  await check('#237 + #238 前台全链路：课程卡片真实 CSS 排版间距 + 同步产物渲染存量 **\\u00A0** 讲义无裸星号', async () => {
    const prodLikeLessonMd = [
      '学习目的：通过本次学习，学习者能清楚区分投资与投机。',
      '',
      '**大家都有做过哪些投资吗？**',
      '',
      '| [ ]买基金 | [ ]余额宝 | [ ]理财产品 |',
      '| --- | --- | --- |',
      '| [ ]股票 | [ ]债券 | [ ]银行定存 |',
      '',
      '其他________________________',
      '',
      '**\u00A0**',
      '',
      '**\u00A0原文片段\u00A0**',
      '',
      '早在1934年：“**投资操作是以深入分析为基础，确保本金的安全，并获得适当的回报**。”',
      '',
      '行内测试：前半**\u00A0**后半，代码块保留 `**\u00A0**`。',
      '',
      '________________________________________________________________________',
      '',
      '**\u00A0**',
      '',
      '** **',
    ].join('\n');

    await withExpressBridge((app) => {
      app.get('/api/courses', (_req, res) => {
        res.json({
          items: [{
            id: '101',
            title: '投资系列课程',
            summary: '投资系列课程第一课',
            accessLevel: 'paid_member',
            status: 'published',
            lessonCount: 1,
            previewCount: 0,
            hasAccess: true,
            myProgress: { completedLessons: 0, lastLessonId: null },
          }],
        });
      });
      app.get('/api/courses/101', (_req, res) => {
        res.json({
          course: { id: '101', title: '投资系列课程', accessLevel: 'paid_member', status: 'published', hasAccess: true },
          chapters: [{
            id: '201', title: '第一章', status: 'published',
            lessons: [{
              id: '301', chapterId: '201', title: '区分投资与投机', status: 'published',
              isFreePreview: false, videoDurationLabel: '49:36', assignmentMode: 'none', progressState: 'not_started',
            }],
          }],
        });
      });
      app.get('/api/courses/101/lessons/301', (_req, res) => {
        res.json({
          course: { id: '101', title: '投资系列课程', showBilibiliLink: true },
          lesson: {
            id: '301', courseId: '101', chapterId: '201', title: '区分投资与投机', status: 'published',
            video: {
              bvid: 'BV1RaCczHEKJ', page: 1, startSec: 0, durationLabel: '49:36',
              embedUrl: 'https://player.bilibili.com/player.html?bvid=BV1RaCczHEKJ&p=1&autoplay=0&danmaku=0',
              watchUrl: 'https://www.bilibili.com/video/BV1RaCczHEKJ/?p=1',
            },
            lectureMarkdown: prodLikeLessonMd,
            assignmentMode: 'none',
            assignmentPromptMd: '',
            submissionState: 'open',
            peerShareState: 'private',
          },
          permissions: { canWatch: true, canSubmitHomework: false, canReadPeerHomeworks: false, canManualComplete: true },
          progress: { state: 'in_progress' },
          myHomework: null,
        });
      });
      app.post('/api/courses/101/lessons/301/view', (_req, res) => res.json({ lessonId: '301', state: 'in_progress' }));
    }, async (bridge) => {
      const env = bootFrontendEnv({
        fetch: bridge.fetch,
        html: '<!DOCTYPE html><html lang="zh-CN"><head></head><body><div id="main-courses"><div id="courses-page-body">正在加载…</div></div></body></html>',
        url: bridge.baseUrl + '/?main=courses',
        styles: ['css/courses.css'],
        globals: {
          username: 'stu_demo',
          api: (p) => p,
          showToast: (m) => { env.window.__lastToast = m; },
          escapeHtml: (s) => String(s == null ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
        },
        scripts: [
          'vendor/cunzaimarkdown/reader.iife.min.js',
          'js/api/client.js',
          'shared/course-editor-adapter.js',
          'js/api/courses-api.js',
          'js/presenters/courses-presenter.js',
          'js/views/courses-view.js',
        ],
      });
      const win = env.window;
      win.loadCoursesPage();

      const body = env.document.getElementById('courses-page-body');
      await waitFor(() => !!body.querySelector('.crs-course-card-body'), 2000, '课程大厅卡片渲染');

      // ---- 验证 #237：卡片体纵向间距 + 底栏两端对齐 + 分隔线 ----
      const cardBody = body.querySelector('.crs-course-card-body');
      const cardFooter = body.querySelector('.crs-course-card-footer');
      assert.ok(cardBody && cardBody.querySelector('.crs-badges') && cardBody.querySelector('.crs-course-card-title'), '卡片主体应包裹徽标与标题');
      assert.ok(cardFooter && cardFooter.querySelector('.crs-lesson-meta') && cardFooter.querySelector('[data-crs-act="open-course"]'), '卡片底栏应包含进度信息与进入课程按钮');

      const bodyStyle = win.getComputedStyle(cardBody);
      assert.strictEqual(bodyStyle.display, 'flex', '卡片主体应为纵向 flex 容器保证徽标与标题留白');
      assert.strictEqual(bodyStyle.flexDirection, 'column');
      assert.strictEqual(bodyStyle.gap, '10px', '徽标与标题之间必须存在 10px 间距避免紧贴');

      const footerStyle = win.getComputedStyle(cardFooter);
      assert.strictEqual(footerStyle.display, 'flex');
      assert.strictEqual(footerStyle.justifyContent, 'space-between', '卡片底栏应左右两端对齐');

      // ---- 验证 #238：进入课程 -> 真实同步产物 CunzaiMarkdownReader 渲染讲义 ----
      userEvents.click(win, body.querySelector('[data-crs-act="open-course"]'));
      await waitFor(() => {
        const mdEl = body.querySelector('#crs-lesson-lecture-md');
        return mdEl && mdEl.innerHTML.includes('原文片段');
      }, 2500, '课时讲义渲染完成');

      assert.ok(body.querySelector('.crs-syllabus-back'), '学习页目录应使用独立返回栏样式');
      assert.ok(body.querySelector('.crs-study-lesson-head'), '学习页标题区应使用独立顶栏样式');

      const lectureEl = body.querySelector('#crs-lesson-lecture-md');
      const htmlWithoutCode = lectureEl.innerHTML.replace(/<code>[\s\S]*?<\/code>/g, '');
      assert.ok(!htmlWithoutCode.includes('**'), '讲义正文不得残留裸 ** 符号: ' + lectureEl.innerHTML);
      assert.ok(lectureEl.innerHTML.includes('<strong>原文片段</strong>'), '带 NBSP 边界的加粗应渲染为 <strong>');
      const codeEl = lectureEl.querySelector('code');
      assert.ok(codeEl && codeEl.textContent === '**\u00A0**', '行内代码中的 **\\u00A0** 应原样保留');
      assert.strictEqual(lectureEl.querySelectorAll('hr').length, 2, '合法下划线分割线与 ASCII ** ** 应保持为 <hr>');

      // 同步验证上游 core.cjs 序列化端：富文本粘贴 NBSP 加粗节点不再输出 **\u00A0**
      const serialized = MdRoundtrip.tiptapDocToMarkdown({
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: '\u00A0', marks: [{ type: 'bold' }] }] },
          { type: 'paragraph', content: [{ type: 'text', text: '\u00A0原文片段\u00A0', marks: [{ type: 'bold' }] }] },
        ],
      }, '', true);
      assert.ok(!serialized.includes('**\u00A0**'), '同步产物 core.cjs 不得再输出 **\\u00A0**');
      assert.ok(serialized.includes('**原文片段**'), '同步产物 core.cjs 应将边界空白移出 ** 外侧');

      assert.strictEqual(body.querySelectorAll('[style]').length, 0, '前台严禁生成内联 style');
      assert.strictEqual(body.querySelectorAll('[onclick]').length, 0, '前台严禁生成内联 onclick');
      assertSettledUI(env, { rootSelector: '#courses-page-body' });
      env.close();
    });
  });

  const failed = results.filter((r) => !r.ok);
  console.log(`\n反馈 #235-#238 回归结果：通过 ${results.length - failed.length} / ${results.length}`);
  if (failed.length) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

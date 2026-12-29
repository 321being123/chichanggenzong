// @test-tier: pure
'use strict';

// ========== 在线课程前端 MVP 接缝与负向收口回归测试（2026-12-06） ==========
// 遵循 .agents/skills/site-regression-test/SKILL.md：
// 加载真实 public/js/api/client.js (window.siteApi) -> CoursesApi -> Presenter -> View，
// 零手写假 siteApi，覆盖前台学习/互看预览与后台按权分流展示，并验证负向收口与零内联属性。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const {
  TOXIC_FIXTURES,
  withExpressBridge,
  bootFrontendEnv,
  userEvents,
  assertSettledUI,
} = require('./helpers/regression-harness');

const ROOT_DIR = path.resolve(__dirname, '..', '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

function loadScript(win, relPath) {
  const code = fs.readFileSync(path.join(PUBLIC_DIR, relPath), 'utf8');
  win.eval(code);
}

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log('  [PASS] ' + name);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.log('  [FAIL] ' + name + ' :: ' + (err && err.stack ? err.stack.split('\n').slice(0, 4).join(' | ') : err));
  }
}

function createDom(html, fetchImpl, url = 'http://localhost:3000/?main=courses') {
  const dom = new JSDOM(html, { url, runScripts: 'outside-only' });
  const win = dom.window;
  const errors = [];
  win.addEventListener('error', (e) => errors.push(e.error || e.message));
  win.fetch = fetchImpl;
  win.api = (p) => p;
  win.showToast = (m) => { win.__lastToast = m; };
  win.escapeHtml = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  win.AbortController = global.AbortController;
  win.URLSearchParams = global.URLSearchParams;
  win.FormData = global.FormData;
  win.CustomEvent = win.CustomEvent;
  return { dom, win, errors };
}

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'application/json' : null) },
    clone() { return this; },
    async json() { return payload; },
    async text() { return JSON.stringify(payload); },
  };
}

async function flush(ms = 30) {
  await new Promise((r) => setTimeout(r, ms));
}

async function waitFor(predicate, timeoutMs = 2500, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await flush(15);
  }
  throw new Error('等待异步渲染条件超时：' + label);
}

async function main() {
  await check('前台接缝：课程大厅 -> 学习页播放器 -> 课后作业互看预览 -> 零内联属性与加载收口', async () => {
    let viewPostCount = 0;
    const fetchImpl = async (url, opts = {}) => {
      const method = (opts.method || 'GET').toUpperCase();
      if (url === '/api/courses' && method === 'GET') {
        return jsonResponse({
          items: [{
            id: '101', title: '价值投资实操课', summary: '财报与估值',
            accessLevel: 'paid_member', status: 'published', lessonCount: 3, previewCount: 1, hasAccess: true,
          }],
        });
      }
      if (url === '/api/courses/101' && method === 'GET') {
        return jsonResponse({
          course: { id: '101', title: '价值投资实操课', accessLevel: 'paid_member', status: 'published', hasAccess: true },
          chapters: [{
            id: '201', title: '第一章', status: 'published',
            lessons: [{
              id: '301', chapterId: '201', title: '第1节 自由现金流', status: 'published',
              isFreePreview: true, assignmentMode: 'required', progressState: 'not_started',
            }],
          }],
        });
      }
      if (url === '/api/courses/101/lessons/301' && method === 'GET') {
        return jsonResponse({
          course: { id: '101', title: '价值投资实操课', showBilibiliLink: true },
          lesson: {
            id: '301', courseId: '101', chapterId: '201', title: '第1节 自由现金流', status: 'published',
            isFreePreview: true,
            video: {
              bvid: 'BV1GJ411x7h7', page: 2, startSec: 30, durationLabel: '18:00',
              embedUrl: 'https://player.bilibili.com/player.html?bvid=BV1GJ411x7h7&p=2&autoplay=0&danmaku=0&t=30',
              watchUrl: 'https://www.bilibili.com/video/BV1GJ411x7h7/?p=2&t=30',
            },
            lectureMarkdown: '## 核心要点\n现金流为王。',
            assignmentMode: 'required',
            assignmentPromptMd: '写一篇自由现金流分析。',
            submissionState: 'open',
            peerShareState: 'private',
          },
          permissions: { canWatch: true, canSubmitHomework: true, canReadPeerHomeworks: false, canManualComplete: false },
          progress: { state: 'in_progress' },
          myHomework: null,
        });
      }
      if (url === '/api/courses/101/lessons/301/view' && method === 'POST') {
        viewPostCount += 1;
        return jsonResponse({ lessonId: '301', state: 'in_progress' });
      }
      return jsonResponse({ error: 'unexpected ' + method + ' ' + url }, 404);
    };

    const { win, errors } = createDom('<div id="main-courses"><div id="courses-page-body">正在加载…</div></div>', fetchImpl);
    win.username = 'stu_demo';
    loadScript(win, 'shared/dialog.js');
    loadScript(win, 'js/api/client.js');
    loadScript(win, 'shared/course-editor-adapter.js');
    loadScript(win, 'js/api/courses-api.js');
    loadScript(win, 'js/presenters/courses-presenter.js');
    loadScript(win, 'js/views/courses-view.js');

    win.loadCoursesPage();
    await flush(50);
    const body = win.document.getElementById('courses-page-body');
    assert.ok(body.textContent.includes('价值投资实操课'), '应渲染课程大厅卡片');
    assert.ok(!body.textContent.includes('正在加载'), '加载文案必须清空');

    // 点击进入课程
    const enterBtn = body.querySelector('[data-crs-act="open-course"]');
    assert.ok(enterBtn);
    enterBtn.click();
    await flush(60);

    const iframe = body.querySelector('iframe.course-player-iframe');
    assert.ok(iframe, '应渲染 B站 iframe 播放器');
    assert.strictEqual(iframe.getAttribute('src'), 'https://player.bilibili.com/player.html?bvid=BV1GJ411x7h7&p=2&autoplay=0&danmaku=0&t=30');
    assert.ok(body.querySelector('a.course-player-link[href*="bilibili.com/video/BV1GJ411x7h7"]'), '应展示去 B 站高清原片链接');
    assert.strictEqual(viewPostCount, 1, '首次进入课时上报一次 view');

    // 移动端展开/收起目录不重复发 view 请求
    const toggleBtn = body.querySelector('[data-crs-act="toggle-syllabus"]');
    toggleBtn.click();
    toggleBtn.click();
    await flush(30);
    assert.strictEqual(viewPostCount, 1, '展开/收起目录不得额外请求后端');

    // 切课后作业页签 -> 输入草稿 -> 经真实 shared/dialog.js 预览同学互看效果弹窗（禁止桩掉 projectModal）
    body.querySelector('[data-crs-act="tab"][data-tab="homework"]').click();
    await flush(50);
    const ta = body.querySelector('.crs-fallback-textarea');
    assert.ok(ta, '测试环境回退文本域应存在');
    ta.value = '我的现金流实操草稿正文_PREVIEW_CHECK';
    ta.dispatchEvent(new win.Event('input', { bubbles: true }));
    const previewBtn = body.querySelector('[data-crs-act="preview-peer-view"]');
    assert.ok(previewBtn, '应展示「👁 预览同学互看效果」按钮');
    previewBtn.click();
    const modalTitleEl = win.document.getElementById('project-modal-title');
    const modalBodyEl = win.document.getElementById('project-modal-body');
    assert.ok(modalTitleEl && modalTitleEl.textContent === '同学互看视角预览', '真实弹窗标题应为同学互看视角预览');
    assert.ok(modalBodyEl && modalBodyEl.textContent.includes('预览效果'), '真实弹窗正文必须挂载提示横幅而非空白');
    assert.ok(modalBodyEl && modalBodyEl.textContent.includes('我的现金流实操草稿正文_PREVIEW_CHECK'), '真实弹窗正文必须展示当前作业草稿内容');

    // 登录页静态顶栏在灰度期不得暴露在线课程入口
    const loginHtml = fs.readFileSync(path.join(PUBLIC_DIR, 'login.html'), 'utf8');
    assert.ok(!loginHtml.includes('href="/?main=courses"'), '灰度期 login.html 静态顶栏不得向未登录游客暴露在线课程入口');

    // 严格 CSP 守卫：零内联 style= / onclick=
    assert.strictEqual(body.querySelectorAll('[style]').length, 0, '严禁生成内联 style');
    assert.strictEqual(body.querySelectorAll('[onclick]').length, 0, '严禁生成内联 onclick');
    assert.strictEqual(errors.length, 0, '不得产生运行期未捕获错误: ' + errors.join('; '));
  });

  await check('后台按权分流：纯助教仅见批改工作台、纯教务仅见排课管理（零越权入口）', async () => {
    // 1) 助教（仅有 course.grade）
    const taFetch = async (url) => {
      if (url === '/api/admin/courses') {
        return jsonResponse({
          capabilities: { adminAll: false, canManageAny: false, canGradeAny: true },
          items: [{ id: '1', title: '指派课程1', canManage: false, canGrade: true, pendingGradeCount: 1 }],
        });
      }
      if (url.startsWith('/api/admin/courses/homeworks?')) {
        return jsonResponse({ counts: { submitted: 1, needs_revision: 0, passed: 0, total: 1 }, items: [] });
      }
      return jsonResponse({}, 200);
    };
    const taEnv = createDom('<section id="view-courses"></section>', taFetch, 'http://localhost:3000/admin.html?view=courses');
    loadScript(taEnv.win, 'js/api/client.js');
    loadScript(taEnv.win, 'shared/course-editor-adapter.js');
    loadScript(taEnv.win, 'js/api/courses-api.js');
    loadScript(taEnv.win, 'js/presenters/admin-courses-presenter.js');
    loadScript(taEnv.win, 'js/views/admin-courses-view.js');
    taEnv.win.renderAdminCourses();
    await flush(50);
    const taRoot = taEnv.win.document.getElementById('view-courses');
    assert.strictEqual(taRoot.querySelector('[data-acrs-act="sub-manage"]'), null, '仅批改助教不得看到排课管理入口');
    assert.ok(taRoot.querySelector('[data-acrs-act="sub-grading"]'), '助教应看到作业批改工作台');
    assert.strictEqual(taEnv.errors.length, 0);

    // 2) 纯教务（仅有 course.manage 无 course.grade）
    const mgrFetch = async (url) => {
      if (url === '/api/admin/courses') {
        return jsonResponse({
          capabilities: { adminAll: false, canManageAny: true, canGradeAny: false },
          items: [{ id: '1', title: '负责课程1', canManage: true, canGrade: false, status: 'draft', accessLevel: 'paid_member', lessonCount: 0 }],
        });
      }
      if (url === '/api/admin/courses/1') {
        return jsonResponse({
          course: { id: '1', title: '负责课程1', summary: '', accessLevel: 'paid_member', status: 'draft', showBilibiliLink: true },
          chapters: [], staff: [], enrollments: [],
        });
      }
      return jsonResponse({}, 200);
    };
    const mgrEnv = createDom('<section id="view-courses"></section>', mgrFetch, 'http://localhost:3000/admin.html?view=courses');
    loadScript(mgrEnv.win, 'js/api/client.js');
    loadScript(mgrEnv.win, 'shared/course-editor-adapter.js');
    loadScript(mgrEnv.win, 'js/api/courses-api.js');
    loadScript(mgrEnv.win, 'js/presenters/admin-courses-presenter.js');
    loadScript(mgrEnv.win, 'js/views/admin-courses-view.js');
    mgrEnv.win.renderAdminCourses();
    await flush(50);
    const mgrRoot = mgrEnv.win.document.getElementById('view-courses');
    assert.ok(mgrRoot.querySelector('[data-acrs-act="sub-manage"]'), '教务应看到课程与名单管理');
    assert.strictEqual(mgrRoot.querySelector('[data-acrs-act="sub-grading"]'), null, '无 course.grade 的纯教务不得看到作业批改工作台');
    assert.strictEqual(mgrEnv.errors.length, 0);
  });

  await check('后台管理全链路接缝（反馈 #217–#223）：新建课程弹窗、页内全宽课时编辑、站内人员下拉搜索、空值提示与中文文案', async () => {
    const postCalls = [];
    const patchCalls = [];
    const searchQueries = [];
    let currentLessons = [];
    const adminFetch = async (url, opts = {}) => {
      const method = (opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      if (url === '/api/admin/courses' && method === 'GET') {
        return jsonResponse({
          capabilities: { adminAll: true, canManageAny: true, canGradeAny: true },
          items: [
            { id: '1', title: '既有课程', canManage: true, canGrade: true, status: 'draft', accessLevel: 'login', lessonCount: currentLessons.length },
          ],
        });
      }
      if (url === '/api/admin/courses' && method === 'POST') {
        postCalls.push({ url, body });
        return jsonResponse({ course: { id: '2', title: body.title, accessLevel: body.accessLevel, status: 'draft' } }, 201);
      }
      if (url.startsWith('/api/admin/courses/users') && method === 'GET') {
        const u = new URL('http://localhost' + url);
        const q = (u.searchParams.get('q') || '').trim();
        searchQueries.push(q);
        const pool = [
          { username: 'alice_ta', nickname: '林助教' },
          { username: 'bob_stu', nickname: '张学员' },
        ];
        const items = q
          ? pool.filter((x) => x.username.includes(q) || x.nickname.includes(q))
          : pool;
        return jsonResponse({ items });
      }
      if ((url === '/api/admin/courses/1' || url === '/api/admin/courses/2') && method === 'GET') {
        const cid = url.endsWith('/2') ? '2' : '1';
        return jsonResponse({
          course: { id: cid, title: cid === '2' ? '浏览器回归新建课' : '既有课程', summary: '', accessLevel: 'login', status: 'draft', showBilibiliLink: true },
          chapters: [{ id: '10', title: '第一章', status: 'published', lessons: currentLessons }],
          staff: [{ id: '81', username: 'daicunzai', nickname: '存在', staff_role: 'manager' }],
          enrollments: [],
        });
      }
      if ((url === '/api/admin/courses/1/lessons' || url === '/api/admin/courses/2/lessons') && method === 'POST') {
        postCalls.push({ url, body });
        currentLessons = [{
          id: '20',
          chapterId: body.chapterId,
          title: body.title,
          status: body.status,
          isFreePreview: body.isFreePreview,
          videoBvid: 'BV1GJ411x7h7',
          videoPage: body.videoPage,
          videoStartSec: body.videoStartSec,
          videoDurationLabel: body.videoDurationLabel,
          assignmentMode: body.assignmentMode,
          lectureMarkdown: body.lectureMarkdown,
          assignmentPromptMd: body.assignmentPromptMd,
          submissionState: 'open',
          peerShareState: 'private',
          homeworkStats: { submitted: 0, needsRevision: 0, passed: 0, draft: 0 },
        }];
        return jsonResponse({ lesson: currentLessons[0] }, 201);
      }
      if (/^\/api\/admin\/courses\/(1|2)\/lessons\/20$/.test(url) && method === 'PATCH') {
        patchCalls.push({ url, body });
        currentLessons[0] = Object.assign({}, currentLessons[0], body);
        return jsonResponse({ lesson: currentLessons[0] }, 200);
      }
      if (/^\/api\/admin\/courses\/(1|2)\/staff$/.test(url) && method === 'POST') {
        postCalls.push({ url, body });
        return jsonResponse({ staff: { id: '82', username: body.username, staff_role: body.staffRole } }, 201);
      }
      if (/^\/api\/admin\/courses\/(1|2)\/enrollments$/.test(url) && method === 'POST') {
        postCalls.push({ url, body });
        return jsonResponse({ enrollment: { id: '91', username: body.username, status: 'active' } }, 201);
      }
      return jsonResponse({}, 200);
    };

    const env = createDom(
      '<section id="view-courses"></section>'
      + '<div id="admin-modal"><div id="admin-modal-box"><h3 id="admin-modal-title"></h3>'
      + '<div id="admin-modal-body"></div><div id="admin-modal-actions"></div></div></div>',
      adminFetch,
      'http://localhost:3000/admin.html?view=courses'
    );
    // 严格复用 public/js/admin.js:74-87 的真实 openAdminModal/closeAdminModal 实现（innerHTML 字符串合同）
    env.win.openAdminModal = function (title, bodyHtml, actionsHtml, options) {
      const m = env.win.document.getElementById('admin-modal');
      const box = env.win.document.getElementById('admin-modal-box');
      if (box) box.classList.toggle('admin-modal--wide', !!(options && options.wide));
      env.win.document.getElementById('admin-modal-title').textContent = title;
      env.win.document.getElementById('admin-modal-body').innerHTML = bodyHtml;
      env.win.document.getElementById('admin-modal-actions').innerHTML = actionsHtml || '';
      m.classList.add('show');
    };
    env.win.closeAdminModal = function () {
      env.win.document.getElementById('admin-modal').classList.remove('show');
    };

    loadScript(env.win, 'js/api/client.js');
    loadScript(env.win, 'shared/course-editor-adapter.js');
    loadScript(env.win, 'js/api/courses-api.js');
    loadScript(env.win, 'js/presenters/admin-courses-presenter.js');
    loadScript(env.win, 'js/views/admin-courses-view.js');
    env.win.renderAdminCourses();
    await flush(60);

    const root = env.win.document.getElementById('view-courses');
    // #220 & #222 & #223：全宽容器、卡片独立头与大白话中文文案
    assert.ok(root.querySelector('.crs-shell.crs-shell--admin'), '后台视图必须使用全宽 .crs-shell--admin 容器消除左右留空');
    assert.ok(root.querySelector('.crs-card-head'), '左侧课程栏必须使用独立 .crs-card-head 防止按钮紧压下方卡片');
    assert.ok(root.textContent.includes('草稿 · 登录免费 · 0 节'), '课程列表必须以中文展示状态与访问档位');
    assert.ok(!root.textContent.includes('draft · login'), '不得向管理员裸露 draft · login 英文枚举');
    assert.ok(root.textContent.includes('课程负责人'), '工作人员角色应展示中文「课程负责人」');

    // #221：未选择站内人员直接点击「+ 添加人员」「+ 加入白名单」或空章节名点击「+ 添加章节」必须给出清晰中文提示且不发 POST
    env.win.__lastToast = '';
    root.querySelector('[data-acrs-act="add-staff"]').click();
    await flush(30);
    assert.ok(env.win.__lastToast.includes('下拉列表'), '未选人点添加人员必须给出明确中文提示');
    assert.strictEqual(postCalls.filter((c) => c.url.endsWith('/staff')).length, 0, '未选人时不得误发添加人员 POST');

    env.win.__lastToast = '';
    root.querySelector('[data-acrs-act="add-enroll"]').click();
    await flush(30);
    assert.ok(env.win.__lastToast.includes('下拉列表'), '未选人点加入白名单必须给出明确中文提示');
    assert.strictEqual(postCalls.filter((c) => c.url.endsWith('/enrollments')).length, 0, '未选人时不得误发白名单 POST');

    env.win.__lastToast = '';
    root.querySelector('[data-acrs-act="add-chapter"]').click();
    assert.ok(env.win.__lastToast.includes('章节名称'), '空章节名点添加章节必须提示输入名称');

    // #218：站内人员搜索下拉选择（聚焦/输入搜昵称 -> 点击选项 -> 添加人员 & 加入白名单）
    const staffSearchInput = root.querySelector('#acrs-staff-search');
    assert.ok(staffSearchInput, '工作人员选择区必须渲染搜索下拉输入框');
    staffSearchInput.value = '林助教';
    staffSearchInput.dispatchEvent(new env.win.Event('input', { bubbles: true }));
    await flush(200);
    const staffDropdown = root.querySelector('#acrs-staff-dropdown');
    assert.strictEqual(staffDropdown.hidden, false, '输入搜索后站内人员下拉列表必须展开');
    assert.ok(searchQueries.includes('林助教'), '应按输入关键词请求 /api/admin/courses/users');
    // 未点选下拉项时手输乱码点击添加仍被阻断
    staffSearchInput.value = '不存在的乱码人名';
    staffSearchInput.dispatchEvent(new env.win.Event('input', { bubbles: true }));
    await flush(200);
    env.win.__lastToast = '';
    root.querySelector('[data-acrs-act="add-staff"]').click();
    assert.ok(env.win.__lastToast.includes('下拉列表'), '手输非站内人员乱码不得直接提交');
    assert.strictEqual(postCalls.filter((c) => c.url.endsWith('/staff')).length, 0);

    // 重新搜索并点选下拉选项
    staffSearchInput.value = '林助教';
    staffSearchInput.dispatchEvent(new env.win.Event('input', { bubbles: true }));
    await flush(200);
    const staffOption = root.querySelector('#acrs-staff-dropdown [data-acrs-act="pick-user"][data-username="alice_ta"]');
    assert.ok(staffOption, '下拉列表应展示匹配到的「林助教 (@alice_ta)」');
    staffOption.click();
    assert.strictEqual(staffDropdown.hidden, true, '点选人员后下拉应自动收起');
    root.querySelector('[data-acrs-act="add-staff"]').click();
    await flush(60);
    assert.ok(postCalls.some((c) => c.url.endsWith('/staff') && c.body && c.body.username === 'alice_ta'), '点选下拉人员后点击添加应真实提交选中的 username');

    // 白名单同样走下拉搜索选择
    const enrollInput = root.querySelector('#acrs-enroll-search');
    enrollInput.value = '张学员';
    enrollInput.dispatchEvent(new env.win.Event('input', { bubbles: true }));
    await flush(200);
    const enrollOption = root.querySelector('#acrs-enroll-dropdown [data-acrs-act="pick-user"][data-username="bob_stu"]');
    assert.ok(enrollOption, '白名单下拉应展示匹配到的「张学员 (@bob_stu)」');
    enrollOption.click();
    root.querySelector('[data-acrs-act="add-enroll"]').click();
    await flush(60);
    assert.ok(postCalls.some((c) => c.url.endsWith('/enrollments') && c.body && c.body.username === 'bob_stu'), '白名单点选后应提交对应 username');

    // #217 不回退：点击「+ 新建课程」弹窗正常且零 [object HTMLDivElement]
    root.querySelector('[data-acrs-act="open-new-course"]').click();
    const modalBody = env.win.document.getElementById('admin-modal-body');
    const modalActions = env.win.document.getElementById('admin-modal-actions');
    assert.ok(!modalBody.textContent.includes('[object HTMLDivElement]'), '新建课程弹窗正文不得出现 [object HTMLDivElement]');
    assert.ok(!modalActions.textContent.includes('[object Object]'), '新建课程弹窗按钮不得出现 [object Object]');
    const titleInput = env.win.document.getElementById('m-crs-title');
    assert.ok(titleInput, '新建课程弹窗必须渲染标题输入框 #m-crs-title');
    titleInput.value = '浏览器回归新建课';
    const confirmBtn = env.win.document.getElementById('acrs-modal-confirm');
    assert.ok(confirmBtn, '新建课程弹窗必须渲染确认按钮 #acrs-modal-confirm');
    confirmBtn.click();
    await flush(60);
    assert.ok(postCalls.some((c) => c.url === '/api/admin/courses' && c.body && c.body.title === '浏览器回归新建课'), '点击创建必须真实提交 POST /api/admin/courses');

    // #219 & #223：点击「+ 新增课时」在页面内全宽打开编辑器（严禁弹窗！），拆分清晰中文字段标签与提示说明
    const adminModalEl = env.win.document.getElementById('admin-modal');
    assert.strictEqual(adminModalEl.classList.contains('show'), false);
    root.querySelector('[data-acrs-act="open-new-lesson"]').click();
    await flush(50);
    assert.strictEqual(adminModalEl.classList.contains('show'), false, '新增课时必须在页面内展开，不得再弹出模态框');
    const editorPage = root.querySelector('.crs-lesson-editor-page');
    assert.ok(editorPage, '应渲染全宽页内课时编辑器 .crs-lesson-editor-page');
    assert.ok(!editorPage.textContent.includes('分 P / 起播秒 / 时长标签'), '不得再合并展示晦涩的「分 P / 起播秒 / 时长标签」');
    assert.ok(editorPage.textContent.includes('视频分集序号'), '应清晰展示独立的视频分集序号标签');
    assert.ok(editorPage.textContent.includes('开始播放位置（秒，选填）'), '应清晰展示独立的开始播放位置标签');
    assert.ok(editorPage.textContent.includes('目录显示时长（选填）'), '应清晰展示独立的目录显示时长标签');
    assert.ok(editorPage.querySelectorAll('.crs-field-hint').length >= 4, '视频与编辑器字段应配备通俗中文填写说明');
    const lectureTa = root.querySelector('#acrs-ls-lecture-host textarea');
    const promptTa = root.querySelector('#acrs-ls-prompt-host textarea');
    assert.ok(lectureTa && promptTa, '页内课时编辑器必须挂载讲义与作业题目两个独立编辑区');

    root.querySelector('#acrs-ls-title').value = '第1节 测试课时';
    root.querySelector('#acrs-ls-video').value = 'BV1GJ411x7h7';
    root.querySelector('#acrs-ls-page').value = '2';
    root.querySelector('#acrs-ls-start').value = '90';
    root.querySelector('#acrs-ls-dur').value = '18:30';
    lectureTa.value = '## 讲义正文\n宽敞的页内编辑体验';
    lectureTa.dispatchEvent(new env.win.Event('input', { bubbles: true }));
    promptTa.value = '请提交分析笔记';
    promptTa.dispatchEvent(new env.win.Event('input', { bubbles: true }));

    root.querySelector('[data-acrs-act="save-lesson-page"]').click();
    await flush(80);
    const createdLessonCall = postCalls.find((c) => /\/api\/admin\/courses\/(1|2)\/lessons$/.test(c.url));
    assert.ok(createdLessonCall && createdLessonCall.body.title === '第1节 测试课时', '页内保存课时必须真实提交 POST');
    assert.strictEqual(createdLessonCall.body.videoPage, 2);
    assert.strictEqual(createdLessonCall.body.videoStartSec, 90);
    assert.strictEqual(createdLessonCall.body.lectureMarkdown, '## 讲义正文\n宽敞的页内编辑体验');
    assert.strictEqual(root.querySelector('.crs-lesson-editor-page'), null, '保存成功后应自动返回课程详情视图');
    assert.ok(root.textContent.includes('1 节'), '新增课时后左侧课程卡片课时数应同步刷新为 1 节');

    // 点击「编辑课时」同样页内打开并回填已存数据，点击保存提交 PATCH
    root.querySelector('[data-acrs-act="edit-lesson"][data-lesson-id="20"]').click();
    await flush(50);
    assert.strictEqual(adminModalEl.classList.contains('show'), false, '编辑课时同样必须在页面内打开，不得弹窗');
    assert.strictEqual(root.querySelector('#acrs-ls-title').value, '第1节 测试课时');
    root.querySelector('#acrs-ls-title').value = '第1节 修订标题';
    root.querySelector('[data-acrs-act="save-lesson-page"]').click();
    await flush(80);
    assert.ok(patchCalls.some((c) => c.body && c.body.title === '第1节 修订标题'), '页内编辑保存必须提交 PATCH');

    assert.strictEqual(root.querySelectorAll('[style]').length, 0, '严禁生成内联 style');
    assert.strictEqual(root.querySelectorAll('[onclick]').length, 0, '严禁生成内联 onclick');
    assert.strictEqual(adminModalEl.querySelectorAll('[onclick]').length, 0, '后台弹窗严禁内联 onclick');
    assert.strictEqual(env.errors.length, 0, '不得产生运行期未捕获错误: ' + env.errors.join('; '));
  });

  await check('在线课程灰度功能权限（course.access）：默认隐藏顶栏，授权后立即可见并可进页', async () => {
    const env = createDom(
      '<nav class="main-nav">'
      + '<button class="main-tab" data-main="home">首页</button>'
      + '<button class="main-tab" data-main="courses" hidden>在线课程</button>'
      + '</nav>'
      + '<div class="main-page" id="main-home"></div>'
      + '<div class="main-page" id="main-courses"><div id="courses-page-body"></div></div>',
      async () => jsonResponse({})
    );
    env.win.username = 'gray_user';
    env.win.api = (p) => p;
    env.win.loadHomeDashboard = () => {};
    let loadCoursesCalls = 0;
    env.win.loadCoursesPage = () => { loadCoursesCalls += 1; };
    let grantedActions = {};
    env.win.SiteAuth = {
      hasAction: (code) => !!grantedActions[code],
      hasAnyAction: (codes) => codes.some((c) => !!grantedActions[c]),
    };

    loadScript(env.win, 'js/access-policy.js');
    loadScript(env.win, 'js/navigation.js');
    env.win.setupMainNav();

    const coursesTab = env.win.document.querySelector('.main-tab[data-main="courses"]');
    assert.strictEqual(coursesTab.hidden, true, '未开通 course.access 灰度权限时，顶栏必须隐藏在线课程');
    assert.strictEqual(env.win.ACCESS_POLICY.isPublic('courses'), false, '灰度期 courses 不得属于公开页');
    assert.strictEqual(env.win.ACCESS_POLICY.requiresLogin('courses'), true, '灰度期 courses 必须要求登录');

    // 未开通权限直达 /?main=courses：不调用 loadCoursesPage，展示未开通提示
    await env.win.switchMain('courses', true);
    assert.strictEqual(loadCoursesCalls, 0, '未开通灰度权限时不得发起课程页加载');
    assert.ok(env.win.document.getElementById('courses-page-body').textContent.includes('未开通'), '应展示未开通灰度权限提示');

    // 开通 course.access 权限并触发 site:permissions-updated -> 顶栏立即显示且可正常加载
    grantedActions = { 'course.access': true };
    env.win.dispatchEvent(new env.win.CustomEvent('site:permissions-updated'));
    assert.strictEqual(coursesTab.hidden, false, '开通 course.access 后顶栏应立即显示在线课程');
    await env.win.switchMain('courses', true);
    assert.strictEqual(loadCoursesCalls, 1, '开通 course.access 后进入在线课程应调用 loadCoursesPage');
    assert.strictEqual(env.errors.length, 0);
  });

  await check('线上反馈 #226 & #227 真实 Express 桥接缝回归：课程/章节/课时三级逻辑节点区分 + 全部 4 类删除动作真实 DELETE 闭环', async () => {
    const toxicStaffId = TOXIC_FIXTURES.HEX64_ACCOUNT_ID;
    const stateDb = {
      courses: [
        {
          id: '101',
          title: '可转债体系课',
          summary: '系统学习可转债估值与条款博弈',
          accessLevel: 'paid_member',
          status: 'published',
          showBilibiliLink: true,
        },
      ],
      chapters: [
        {
          id: '501',
          courseId: '101',
          // 复刻用户线上真实数字命名毒性夹具（章节名 "111"，课时名 "1"、"2"）
          title: '111',
          status: 'published',
        },
      ],
      lessons: [
        {
          id: '601',
          courseId: '101',
          chapterId: '501',
          title: '1',
          status: 'published',
          isFreePreview: false,
          videoBvid: 'BV15V2ZYVEHi',
          videoPage: 1,
          videoStartSec: 0,
          videoDurationLabel: '12:00',
          assignmentMode: 'none',
          submissionState: 'open',
          peerShareState: 'private',
          homeworkStats: { submitted: 0, needsRevision: 0, passed: 0 },
        },
        {
          id: '602',
          courseId: '101',
          chapterId: '501',
          title: '2',
          status: 'published',
          isFreePreview: false,
          videoBvid: '',
          videoPage: 1,
          videoStartSec: 0,
          videoDurationLabel: '',
          assignmentMode: 'none',
          submissionState: 'open',
          peerShareState: 'private',
          homeworkStats: { submitted: 0, needsRevision: 0, passed: 0 },
        },
      ],
      staff: [
        { id: '701', courseId: '101', username: 'daicunzai', nickname: '存在', staff_role: 'manager' },
        { id: toxicStaffId, courseId: '101', username: 'ta_helper', nickname: '王助教', staff_role: 'grader' },
      ],
    };

    const deleteCalls = [];

    await withExpressBridge((app) => {
      app.get('/api/admin/courses', (_req, res) => {
        res.json({
          capabilities: { adminAll: true, canManageAny: true, canGradeAny: true },
          items: stateDb.courses.map((c) => ({
            ...c,
            canManage: true,
            canGrade: true,
            lessonCount: stateDb.lessons.filter((l) => l.courseId === c.id).length,
          })),
        });
      });

      app.get('/api/admin/courses/:courseId', (req, res) => {
        const course = stateDb.courses.find((c) => c.id === req.params.courseId);
        if (!course) return res.status(404).json({ error: '课程不存在' });
        const chapters = stateDb.chapters
          .filter((ch) => ch.courseId === course.id)
          .map((ch) => ({
            ...ch,
            lessons: stateDb.lessons.filter((l) => l.chapterId === ch.id),
          }));
        res.json({
          course,
          chapters,
          staff: stateDb.staff.filter((s) => s.courseId === course.id),
          enrollments: [],
        });
      });

      app.delete('/api/admin/courses/:courseId/staff/:staffId', (req, res) => {
        deleteCalls.push({ kind: 'staff', courseId: req.params.courseId, id: req.params.staffId });
        stateDb.staff = stateDb.staff.filter((s) => !(s.courseId === req.params.courseId && s.id === req.params.staffId));
        res.json({ ok: true });
      });

      app.delete('/api/admin/courses/:courseId/lessons/:lessonId', (req, res) => {
        deleteCalls.push({ kind: 'lesson', courseId: req.params.courseId, id: req.params.lessonId });
        stateDb.lessons = stateDb.lessons.filter((l) => !(l.courseId === req.params.courseId && l.id === req.params.lessonId));
        res.json({ ok: true });
      });

      app.delete('/api/admin/courses/:courseId/chapters/:chapterId', (req, res) => {
        deleteCalls.push({ kind: 'chapter', courseId: req.params.courseId, id: req.params.chapterId });
        stateDb.chapters = stateDb.chapters.filter((ch) => !(ch.courseId === req.params.courseId && ch.id === req.params.chapterId));
        stateDb.lessons = stateDb.lessons.filter((l) => l.chapterId !== req.params.chapterId);
        res.json({ ok: true });
      });

      app.delete('/api/admin/courses/:courseId', (req, res) => {
        deleteCalls.push({ kind: 'course', courseId: req.params.courseId });
        stateDb.courses = stateDb.courses.filter((c) => c.id !== req.params.courseId);
        res.json({ ok: true });
      });
    }, async (bridge) => {
      const toasts = [];
      const env = bootFrontendEnv({
        rootDir: ROOT_DIR,
        url: 'http://localhost:3000/admin.html?view=courses',
        html: '<section id="view-courses"></section>',
        styles: ['shared/style.css', 'css/courses.css'],
        scripts: [
          'js/utils.js',
          'js/api/client.js',
          'shared/course-editor-adapter.js',
          'js/api/courses-api.js',
          'js/presenters/admin-courses-presenter.js',
          'js/views/admin-courses-view.js',
        ],
        fetch: bridge.fetch,
        globals: {
          api: (p) => p,
          showToast: (msg) => { toasts.push(String(msg || '')); },
        },
      });

      try {
        const root = env.document.getElementById('view-courses');
        env.window.renderAdminCourses();
        await waitFor(
          () => Boolean(root.querySelector('.crs-node-course-banner')) && !env.window.AdminCoursesPresenter.state.loading,
          2500,
          '课程三级节点横幅首次挂载'
        );

        assertSettledUI(env, { rootSelector: '#view-courses' });

        // ---------- #227 断言：课程 -> 第 N 章 -> 课时 N.K 三级逻辑节点视觉与 DOM 结构清晰区分 ----------
        const courseBanner = root.querySelector('.crs-node-course-banner');
        assert.ok(courseBanner, '右侧顶部必须渲染独立一级节点 .crs-node-course-banner');
        assert.strictEqual(
          courseBanner.querySelector('.crs-node-tag--course').textContent.trim(),
          '课程',
          '一级节点必须带有醒目「课程」身份标签'
        );
        assert.ok(courseBanner.textContent.includes('共 1 章 · 2 节课时'), '课程横幅必须汇总当前章数与课时总数');

        // 严禁再将作业批改卡片类 .crs-attempt-card / .crs-peer-card 混用于章节与课时目录编排
        assert.strictEqual(root.querySelectorAll('.crs-attempt-card').length, 0, '章节目录禁止混用作业轮次 .crs-attempt-card');
        assert.strictEqual(root.querySelectorAll('.crs-peer-card').length, 0, '课时条目禁止混用互看卡片 .crs-peer-card');

        const chapterNode = root.querySelector('.crs-chapter-node[data-chapter-node="501"]');
        assert.ok(chapterNode, '二级章节必须使用专属分组容器 .crs-chapter-node');
        assert.strictEqual(
          chapterNode.querySelector('.crs-chapter-node-head .crs-node-tag--chapter').textContent.trim(),
          '第 1 章',
          '章节节点头部必须标明「第 1 章」层级标签，防止纯数字标题 "111" 语义不明'
        );
        assert.strictEqual(chapterNode.querySelector('.crs-chapter-node-title').textContent.trim(), '111');
        assert.ok(chapterNode.querySelector('.crs-chapter-node-count').textContent.includes('共 2 节课时'));

        const lessonNodes = chapterNode.querySelectorAll('.crs-lesson-tree > .crs-lesson-node');
        assert.strictEqual(lessonNodes.length, 2, '三级课时节点必须挂载在章节内的缩进树 .crs-lesson-tree 下');
        assert.strictEqual(
          lessonNodes[0].querySelector('.crs-node-tag--lesson').textContent.trim(),
          '课时 1.1',
          '第一个课时必须标明「课时 1.1」层级序号标签，与纯数字标题 "1" 明确区分'
        );
        assert.strictEqual(lessonNodes[0].querySelector('.crs-lesson-node-title').textContent.trim(), '1');
        assert.ok(lessonNodes[0].querySelector('.crs-lesson-node-main'), '课时节点须具备左侧信息区');
        assert.ok(lessonNodes[0].querySelector('.crs-lesson-node-actions'), '课时节点须具备右侧紧凑操作区');
        assert.strictEqual(lessonNodes[1].querySelector('.crs-node-tag--lesson').textContent.trim(), '课时 1.2');

        // 进入编辑课时页，核查顶栏三级节点归属面包屑
        userEvents.click(env.window, lessonNodes[0].querySelector('[data-acrs-act="edit-lesson"]'));
        await waitFor(() => Boolean(root.querySelector('.crs-editor-breadcrumb')), 2000, '课时编辑器面包屑渲染');
        const breadcrumb = root.querySelector('.crs-editor-breadcrumb');
        assert.ok(breadcrumb, '课时编辑页须展示三级节点归属面包屑');
        assert.ok(breadcrumb.querySelector('.crs-node-tag--course'), '面包屑须包含课程标签');
        assert.ok(breadcrumb.querySelector('.crs-node-tag--chapter'), '面包屑须包含章节标签');
        assert.ok(breadcrumb.querySelector('.crs-node-tag--lesson'), '面包屑须包含课时标签');
        userEvents.click(env.window, root.querySelector('[data-acrs-act="close-lesson-editor"]'));
        await waitFor(
          () => Boolean(root.querySelector('.crs-node-course-banner')) && !root.querySelector('.crs-editor-breadcrumb'),
          2000,
          '关闭课时编辑器返回课程目录'
        );

        // ---------- #226 断言：全部 4 类后台删除/移除动作经真实 client.js -> Express DELETE 顺畅闭环 ----------
        // 1) 移除助教（含 64 位十六进制毒性 ID）
        const removeStaffBtn = root.querySelector(`[data-acrs-act="remove-staff"][data-staff-id="${toxicStaffId}"]`);
        assert.ok(removeStaffBtn, '应渲染助教移除按钮');
        userEvents.click(env.window, removeStaffBtn);
        await waitFor(
          () => toasts.includes('已移除课程工作人员')
            && !root.querySelector(`[data-staff-id="${toxicStaffId}"]`)
            && !env.window.AdminCoursesPresenter.state.loading,
          2500,
          '移除助教及课程详情回读完成'
        );
        assert.ok(
          !toasts.some((t) => t.includes('is not a function')),
          '移除人员严禁再抛出 apiClient(...).delete is not a function: ' + toasts.join(' | ')
        );
        assert.ok(toasts.includes('已移除课程工作人员'), '移除人员后应弹出成功提示');
        assert.deepStrictEqual(deleteCalls[0], { kind: 'staff', courseId: '101', id: toxicStaffId });
        assert.strictEqual(root.querySelector(`[data-staff-id="${toxicStaffId}"]`), null, '助教行应从 DOM 移除');

        // 2) 删除课时 602 + 601
        userEvents.click(env.window, root.querySelector('[data-acrs-act="delete-lesson"][data-lesson-id="602"]'));
        await waitFor(
          () => deleteCalls.some((c) => c.kind === 'lesson' && c.id === '602')
            && !root.querySelector('[data-acrs-act="delete-lesson"][data-lesson-id="602"]')
            && !env.window.AdminCoursesPresenter.state.loading,
          2500,
          '删除课时602及回读完成'
        );
        userEvents.click(env.window, root.querySelector('[data-acrs-act="delete-lesson"][data-lesson-id="601"]'));
        await waitFor(
          () => Boolean(root.querySelector('.crs-lesson-tree-empty')) && !env.window.AdminCoursesPresenter.state.loading,
          2500,
          '删除课时601及空课时态回读完成'
        );
        assert.ok(toasts.includes('课时已删除'));
        assert.ok(root.querySelector('.crs-lesson-tree-empty'), '删空本章课时后应展示本章暂无课时引导空态');

        // 3) 删除章节 501
        userEvents.click(env.window, root.querySelector('[data-acrs-act="delete-chapter"][data-chapter-id="501"]'));
        await waitFor(
          () => Boolean(root.querySelector('.crs-outline-empty')) && !env.window.AdminCoursesPresenter.state.loading,
          2500,
          '删除章节501及空章节态回读完成'
        );
        assert.ok(toasts.includes('章节已删除'));
        assert.ok(root.querySelector('.crs-outline-empty'), '删空章节后应展示课程暂无章节引导空态');

        // 4) 删除课程 101
        userEvents.click(env.window, root.querySelector('[data-acrs-act="delete-course"]'));
        await waitFor(
          () => toasts.includes('课程已删除')
            && deleteCalls.length === 5
            && !env.window.AdminCoursesPresenter.state.loading,
          2500,
          '删除课程101及列表回读完成'
        );
        assert.ok(toasts.includes('课程已删除'));
        assert.strictEqual(deleteCalls.map((c) => c.kind).join(','), 'staff,lesson,lesson,chapter,course');

        assertSettledUI(env, { rootSelector: '#view-courses' });
        await flush(15);
      } finally {
        env.close();
      }
    });
  });

  await check('系统设置「全站展示在线课程」开关：后台保存 -> /api/me 下发 -> 游客与普通用户前台顶栏/分组/进页实时联动与关闭回退', async () => {
    const store = {
      register_open: '1',
      register_code: '',
      require_email: '0',
      courses_public: '0',
    };
    const putCalls = [];
    let currentMeMode = 'guest'; // 'guest' | 'plain_user'

    await withExpressBridge((app) => {
      app.get('/api/admin/settings', (req, res) => {
        res.json({
          register_open: store.register_open,
          register_code: store.register_code,
          require_email: store.require_email,
          courses_public: store.courses_public,
          external_apis: { tushare: { mode: 'auto', primary: {}, backup: {}, test_results: {} } },
        });
      });
      app.put('/api/admin/settings', (req, res) => {
        const b = req.body || {};
        putCalls.push(Object.assign({}, b));
        if (Object.prototype.hasOwnProperty.call(b, 'register_open')) {
          store.register_open = (b.register_open === false || b.register_open === '0') ? '0' : '1';
        }
        if (Object.prototype.hasOwnProperty.call(b, 'register_code')) {
          store.register_code = String(b.register_code || '');
        }
        if (Object.prototype.hasOwnProperty.call(b, 'require_email')) {
          store.require_email = (b.require_email === true || b.require_email === '1') ? '1' : '0';
        }
        if (Object.prototype.hasOwnProperty.call(b, 'courses_public')) {
          store.courses_public = (b.courses_public === true || b.courses_public === '1') ? '1' : '0';
        }
        res.json({ ok: true });
      });
      app.get('/api/me', (req, res) => {
        const siteFeatures = { coursesPublic: store.courses_public === '1' };
        if (req.headers['x-test-client'] === 'admin') {
          return res.json({
            username: 'site_owner',
            nickname: '站长',
            role: 'admin',
            status: 'active',
            accountIdentity: 'owner-id-01',
            staff: true,
            permissions: ['settings.read', 'settings.write'],
            roles: [{ code: 'role.site_owner', name: '站点所有者' }],
            actions: { 'settings.read': true, 'settings.write': true },
            capabilities: {},
            siteFeatures,
          });
        }
        if (currentMeMode === 'guest') {
          return res.json({ username: null, siteFeatures });
        }
        return res.json({
          username: 'plain_member',
          nickname: '普通会员',
          role: 'user',
          status: 'active',
          accountIdentity: TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
          staff: false,
          permissions: [],
          roles: [{ code: 'role.user', name: '普通用户' }],
          actions: { 'course.access': false, 'course.admin_all': false },
          capabilities: {},
          siteFeatures,
        });
      });
    }, async (bridge) => {
      const adminFetch = (input, init) => {
        const opts = Object.assign({}, init);
        opts.headers = Object.assign({}, opts.headers || {}, { 'x-test-client': 'admin' });
        return bridge.fetch(input, opts);
      };
      // A) 后台「系统设置」真实 client.js + admin-presenter.js + admin.js
      const adminEnv = bootFrontendEnv({
        rootDir: ROOT_DIR,
        url: 'http://localhost:3000/admin.html?view=settings',
        html: '<!DOCTYPE html><html lang="zh-CN"><head><meta name="base-url" content=""></head><body>'
          + '<div id="view-settings"></div>'
          + '<div id="toast"></div>'
          + '</body></html>',
        styles: ['shared/style.css'],
        scripts: [
          'js/utils.js',
          'js/api/client.js',
          'js/site-auth.js',
          'js/presenters/admin-presenter.js',
          'js/admin.js',
          'js/views/admin-jobs-view.js',
          'js/views/admin-settings-content-view.js',
        ],
        fetch: adminFetch,
      });
      // B) 前台真实 client.js + site-auth.js + session.js + session-presenter.js + access-policy.js + navigation.js
      const siteEnv = bootFrontendEnv({
        rootDir: ROOT_DIR,
        url: 'http://localhost:3000/',
        html: '<!DOCTYPE html><html lang="zh-CN"><head><meta name="base-url" content=""></head><body>'
          + '<nav class="main-nav">'
          + '<button class="main-tab" data-main="home">首页</button>'
          + '<button class="main-tab" data-main="knowledge">投资笔记</button>'
          + '<button class="main-tab" data-main="courses" hidden>在线课程</button>'
          + '</nav>'
          + '<div id="top-user"></div>'
          + '<div class="main-page" id="main-home"></div>'
          + '<div class="main-page" id="main-courses"><div id="courses-page-body"></div></div>'
          + '</body></html>',
        styles: ['shared/style.css'],
        scripts: [
          'js/utils.js',
          'js/api/client.js',
          'js/site-auth.js',
          'js/access-policy.js',
          'js/session.js',
          'js/presenters/session-presenter.js',
          'js/navigation.js',
        ],
        fetch: bridge.fetch,
      });

      try {
        const adminToasts = [];
        adminEnv.window.showToast = (msg) => { adminToasts.push(String(msg || '')); };
        adminEnv.window.adminLoadOverviewBadges = () => Promise.resolve();
        await adminEnv.window.checkAuth();
        await flush(5);

        let loadCoursesCalls = 0;
        let mobileSyncCalls = 0;
        siteEnv.window.loadHomeDashboard = () => {};
        siteEnv.window.loadCoursesPage = () => { loadCoursesCalls += 1; };
        siteEnv.window.renderAuthUser = () => {};
        siteEnv.window.startNotificationPolling = () => {};
        siteEnv.window.MobileUI = {
          closeMenus: () => {},
          syncNavigation: () => { mobileSyncCalls += 1; },
        };
        siteEnv.window.setupMainNav();

        // 1) 初始关闭态：后台渲染未勾选；前台游客与普通用户均隐藏在线课程
        adminEnv.window.renderSettings();
        await waitFor(() => Boolean(adminEnv.document.getElementById('set-courses-public')), 2500, '系统设置渲染完成');
        const toggleEl = adminEnv.document.getElementById('set-courses-public');
        assert.strictEqual(toggleEl.checked, false, '默认 courses_public=0 时勾选框必须未勾选');

        currentMeMode = 'guest';
        await siteEnv.window.checkAuth();
        const coursesTab = siteEnv.document.querySelector('.main-tab[data-main="courses"]');
        assert.strictEqual(coursesTab.hidden, true, '开关关闭时游客顶栏必须隐藏在线课程');
        assert.strictEqual(siteEnv.window.ACCESS_POLICY.isPublic('courses'), false);
        assert.strictEqual(siteEnv.window.ACCESS_POLICY.requiresLogin('courses'), true);
        assert.strictEqual(siteEnv.window.ACCESS_POLICY.hasRequiredAction('courses'), false);
        assert.strictEqual(
          siteEnv.window.getVisibleNavGroups().some((g) => g.pages.includes('courses')),
          false,
          '开关关闭时移动/分组导航不得包含 courses'
        );

        currentMeMode = 'plain_user';
        await siteEnv.window.checkAuth();
        assert.strictEqual(coursesTab.hidden, true, '开关关闭时无 course.access 普通用户仍须隐藏在线课程');
        await siteEnv.window.switchMain('courses', true);
        assert.strictEqual(loadCoursesCalls, 0, '开关关闭且无权限直达 courses 不得发起课程加载');
        assert.ok(siteEnv.document.getElementById('courses-page-body').textContent.includes('未开通'));

        // 2) 管理员在后台勾选「全站展示在线课程」并点击保存（真实 PUT /api/admin/settings）
        userEvents.click(adminEnv.window, toggleEl);
        assert.strictEqual(toggleEl.checked, true, '点击勾选框后应变为勾选态');
        await adminEnv.window.submitSettings();
        await waitFor(() => putCalls.length === 1 && store.courses_public === '1', 2500, '保存全站展示开关生效');
        assert.strictEqual(putCalls[0].courses_public, true, 'PUT /api/admin/settings 必须提交 courses_public: true');
        assert.ok(adminToasts.some((t) => t.includes('已保存')), '保存成功应提示用户');

        // 3) 游客刷新会话 -> 顶栏与分组导航立即可见，且可免登录直接进入在线课程页
        const prevMobileSync = mobileSyncCalls;
        currentMeMode = 'guest';
        await siteEnv.window.checkAuth();
        assert.strictEqual(siteEnv.window.SiteAuth.isLoggedIn(), false, '游客仍保持未登录状态');
        assert.strictEqual(siteEnv.window.SiteAuth.hasSiteFeature('coursesPublic'), true);
        assert.strictEqual(coursesTab.hidden, false, '开启全站展示后，游客顶栏必须立即显示在线课程');
        assert.ok(mobileSyncCalls > prevMobileSync, '开关变化必须通知移动端抽屉同步刷新');
        assert.strictEqual(siteEnv.window.ACCESS_POLICY.isPublic('courses'), true);
        assert.strictEqual(siteEnv.window.ACCESS_POLICY.requiresLogin('courses'), false);
        assert.strictEqual(siteEnv.window.ACCESS_POLICY.hasRequiredAction('courses'), true);
        assert.strictEqual(
          siteEnv.window.getVisibleNavGroups().some((g) => g.pages.includes('courses')),
          true,
          '开启全站展示后，分组导航必须包含 courses'
        );
        await siteEnv.window.switchMain('courses', true);
        assert.strictEqual(loadCoursesCalls, 1, '开启全站展示后，游客进入在线课程必须直接调用 loadCoursesPage');

        // 4) 普通登录用户（无 course.access）同样立即显示并可正常进入
        currentMeMode = 'plain_user';
        await siteEnv.window.checkAuth();
        assert.strictEqual(coursesTab.hidden, false, '开启全站展示后，普通登录用户顶栏也必须显示在线课程');
        await siteEnv.window.switchMain('courses', true);
        assert.strictEqual(loadCoursesCalls, 2, '开启全站展示后，普通登录用户可正常加载在线课程');

        // 5) 管理员取消勾选并保存 -> 前台立即回退隐藏（负向收口）
        userEvents.click(adminEnv.window, toggleEl);
        assert.strictEqual(toggleEl.checked, false);
        await adminEnv.window.submitSettings();
        await waitFor(() => putCalls.length === 2 && store.courses_public === '0', 2500, '关闭全站展示开关生效');
        assert.strictEqual(putCalls[1].courses_public, false);

        await siteEnv.window.checkAuth();
        assert.strictEqual(coursesTab.hidden, true, '关闭全站展示后，普通用户顶栏必须重新隐藏');
        assert.strictEqual(siteEnv.window.ACCESS_POLICY.isPublic('courses'), false);
        assert.strictEqual(siteEnv.window.ACCESS_POLICY.requiresLogin('courses'), true);
        assert.strictEqual(siteEnv.window.ACCESS_POLICY.hasRequiredAction('courses'), false);

        assertSettledUI(adminEnv, { rootSelector: '#view-settings' });
        assertSettledUI(siteEnv, { rootSelector: '#main-courses' });
      } finally {
        adminEnv.close();
        siteEnv.close();
      }
    });
  });

  const failed = results.filter((r) => !r.ok);
  console.log(`\n在线课程前端接缝回归完成：${results.length - failed.length} 通过 / ${failed.length} 失败`);
  if (failed.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});

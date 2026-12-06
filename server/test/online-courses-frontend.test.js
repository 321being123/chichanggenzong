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

const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');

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

  await check('后台弹窗真实接缝（反馈 #217）：openAdminModal HTML 合同下新建课程与新增课时零 [object HTMLDivElement]', async () => {
    const postCalls = [];
    const adminFetch = async (url, opts = {}) => {
      const method = (opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      if (url === '/api/admin/courses' && method === 'GET') {
        return jsonResponse({
          capabilities: { adminAll: true, canManageAny: true, canGradeAny: true },
          items: [{ id: '1', title: '既有课程', canManage: true, canGrade: true, status: 'draft', accessLevel: 'paid_member', lessonCount: 0 }],
        });
      }
      if (url === '/api/admin/courses' && method === 'POST') {
        postCalls.push({ url, body });
        return jsonResponse({ course: { id: '2', title: body.title, accessLevel: body.accessLevel, status: 'draft' } }, 201);
      }
      if ((url === '/api/admin/courses/1' || url === '/api/admin/courses/2') && method === 'GET') {
        const cid = url.endsWith('/2') ? '2' : '1';
        return jsonResponse({
          course: { id: cid, title: cid === '2' ? '浏览器回归新建课' : '既有课程', summary: '', accessLevel: 'paid_member', status: 'draft', showBilibiliLink: true },
          chapters: [{ id: '10', title: '第一章', status: 'published', lessons: [] }],
          staff: [], enrollments: [],
        });
      }
      if ((url === '/api/admin/courses/1/lessons' || url === '/api/admin/courses/2/lessons') && method === 'POST') {
        postCalls.push({ url, body });
        return jsonResponse({ lesson: { id: '20', title: body.title } }, 201);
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
    // 1) 点击「+ 新建课程」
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

    // 2) 点击「+ 新增课时」
    root.querySelector('[data-acrs-act="open-new-lesson"]').click();
    assert.ok(!modalBody.textContent.includes('[object HTMLDivElement]'), '新增课时弹窗正文不得出现 [object HTMLDivElement]');
    assert.ok(!modalActions.textContent.includes('[object Object]'), '新增课时弹窗按钮不得出现 [object Object]');
    const lsTitle = env.win.document.getElementById('m-ls-title');
    assert.ok(lsTitle, '新增课时弹窗必须渲染课时标题输入框 #m-ls-title');
    lsTitle.value = '第1节 测试课时';
    env.win.document.getElementById('acrs-modal-confirm').click();
    await flush(60);
    assert.ok(postCalls.some((c) => /\/api\/admin\/courses\/(1|2)\/lessons$/.test(c.url) && c.body && c.body.title === '第1节 测试课时'), '点击保存课时必须真实提交 POST /api/admin/courses/:id/lessons');
    assert.strictEqual(env.win.document.getElementById('admin-modal').querySelectorAll('[onclick]').length, 0, '后台弹窗严禁内联 onclick');
    assert.strictEqual(env.errors.length, 0);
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

  const failed = results.filter((r) => !r.ok);
  console.log(`\n在线课程前端接缝回归完成：${results.length - failed.length} 通过 / ${failed.length} 失败`);
  if (failed.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});

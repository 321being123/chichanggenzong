'use strict';

// ========== 在线课程与作业批改跨层回归验收套件（AC-01～AC-10，2026-12-06） ==========
// 契约：docs/在线课程与作业批改研发方案_20261205.md §8.2。
// 隔离：使用 createMigratedDatabase 临时隔离 PostgreSQL 库 + 临时 COURSE_UPLOAD_DIR，
// 走真实 HTTP 路由 -> Service -> Repository -> PostgreSQL 跨层接缝，绝不触碰业务库。
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const express = require('express');
const sharp = require('sharp');
const { Client } = require('pg');

require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

const { testDatabaseConfig } = require('./lib/testDatabase');
const { createMigratedDatabase } = require('./helpers/migrated-database');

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

async function makePngBuffer(r = 60, g = 130, b = 220, w = 64, h = 48) {
  return sharp({
    create: { width: w, height: h, channels: 4, background: { r, g, b, alpha: 1 } },
  }).png().toBuffer();
}

function makeClient(baseUrl) {
  let cookie = '';
  async function raw(method, urlPath, { body, headers = {} } = {}) {
    const hdrs = Object.assign({}, headers);
    if (cookie) hdrs.cookie = cookie;
    let payload = body;
    if (body !== undefined && !(typeof globalThis.FormData === 'function' && body instanceof globalThis.FormData) && !Buffer.isBuffer(body) && typeof body !== 'string') {
      hdrs['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const resp = await fetch(baseUrl + urlPath, {
      method,
      headers: hdrs,
      body: payload,
    });
    const sc = resp.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    const ct = String(resp.headers.get('content-type') || '');
    let data = null;
    if (resp.status !== 204 && resp.status !== 304) {
      if (ct.includes('application/json')) {
        data = await resp.json().catch(() => null);
      } else {
        data = Buffer.from(await resp.arrayBuffer());
      }
    }
    return { status: resp.status, headers: resp.headers, data };
  }

  async function uploadPng(pngBuf, filename = 'shot.png', extraHeaders = {}) {
    const boundary = '----CourseTestBoundary' + crypto.randomBytes(6).toString('hex');
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: image/png\r\n\r\n`
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
    const multipart = Buffer.concat([head, pngBuf, tail]);
    return raw('POST', '/api/courses/attachments', {
      body: multipart,
      headers: Object.assign({
        'content-type': `multipart/form-data; boundary=${boundary}`,
        'content-length': String(multipart.length),
      }, extraHeaders),
    });
  }

  return {
    raw,
    uploadPng,
    get: (p, headers) => raw('GET', p, { headers }),
    post: (p, body, headers) => raw('POST', p, { body, headers }),
    put: (p, body, headers) => raw('PUT', p, { body, headers }),
    patch: (p, body, headers) => raw('PATCH', p, { body, headers }),
    del: (p, headers) => raw('DELETE', p, { headers }),
  };
}

async function main() {
  const tempDbName = 'migtest_online_courses_' + Date.now() + '_' + process.pid;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'course-test-'));
  const uploadDir = path.join(tempRoot, 'course-uploads');
  fs.mkdirSync(uploadDir, { recursive: true });
  process.env.COURSE_UPLOAD_DIR = uploadDir;

  const adminClient = new Client({ ...testDatabaseConfig(), connectionTimeoutMillis: 10000 });
  await adminClient.connect();
  let server = null;
  let dbModule = null;

  try {
    await createMigratedDatabase(adminClient, tempDbName);

    dbModule = require('../db');
    const { pool, hashPwd, registerUser } = dbModule;
    const accessControl = require('../services/accessControl');
    const storageRetention = require('../services/storageRetention');
    const attachmentService = require('../application/courseAttachmentService');
    const { securityHeaders } = require('../middleware/security');
    const { errorHandler } = require('../middleware/errorHandler');
    const authRouter = require('../routes/auth');
    const coursesRouter = require('../routes/courses');
    const adminCoursesRouter = require('../routes/adminCourses');
    const notificationsRouter = require('../routes/notifications');
    let lazyAdminRouter = null;

    await accessControl.syncBuiltinRoles();

    // 确保存在 custom.paid_member 角色供 C1 会员课实时有效期裁决测试
    await pool.query(
      `INSERT INTO public.auth_roles (code, name, kind, description, is_active)
       VALUES ('custom.paid_member', '付费社群会员', 'custom', '测试付费社群会员', TRUE)
       ON CONFLICT (code) DO UPDATE SET is_active = TRUE`
    );

    // 构造真实 HTTP Express 应用（含安全头、会话、认证、前后台课程、通知路由）
    const app = express();
    app.use(express.json({ limit: '2mb' }));
    const sessions = new Map();
    let sidSeq = 1;
    app.use((req, res, next) => {
      const cookie = String(req.headers.cookie || '');
      const m = /sid=([^;]+)/.exec(cookie);
      let sid = m ? m[1] : null;
      if (!sid || !sessions.has(sid)) {
        sid = 's' + (sidSeq++);
        sessions.set(sid, {});
      }
      const bind = (id) => {
        const data = sessions.get(id) || {};
        sessions.set(id, data);
        req.session = data;
        req.session.regenerate = (cb) => {
          const nextId = 's' + (sidSeq++);
          sessions.set(nextId, {});
          sid = nextId;
          bind(nextId);
          res.setHeader('set-cookie', 'sid=' + nextId + '; Path=/; HttpOnly');
          cb(null);
        };
        req.session.save = (cb) => {
          res.setHeader('set-cookie', 'sid=' + sid + '; Path=/; HttpOnly');
          cb(null);
        };
        req.session.destroy = (cb) => {
          sessions.delete(sid);
          if (cb) cb(null);
        };
      };
      bind(sid);
      next();
    });
    app.use(securityHeaders);
    app.use('/api', authRouter);
    app.use('/api/admin/courses', adminCoursesRouter);
    app.use('/api/admin', (req, res, next) => (lazyAdminRouter ? lazyAdminRouter(req, res, next) : next()));
    app.use('/api/courses', coursesRouter);
    app.use('/api/notifications', notificationsRouter);
    app.use(errorHandler);

    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl = 'http://127.0.0.1:' + server.address().port;

    async function createUserAndLogin(username, nickname, roleCodes = [], roleExpirations = {}) {
      await registerUser(username, hashPwd('TestPass123!'), { nickname });
      const uRes = await pool.query('SELECT subject_id::text AS sid FROM public.users WHERE username=$1', [username]);
      const subjectId = uRes.rows[0].sid;
      for (const code of roleCodes) {
        const exp = roleExpirations[code] || null;
        await pool.query(
          `INSERT INTO public.auth_member_roles (username, subject_id, role_code, source, expires_at)
           VALUES ($1, $2::uuid, $3, $4, $5)
           ON CONFLICT (subject_id, role_code) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
          [username, subjectId, code, code === 'custom.paid_member' ? 'membership' : 'manual', exp]
        );
      }
      const cli = makeClient(baseUrl);
      const login = await cli.post('/api/login', { username, password: 'TestPass123!' });
      assert.strictEqual(login.status, 200, `登录 ${username} 失败: ${JSON.stringify(login.data)}`);
      return { username, subjectId, cli };
    }

    // 自定义仅批改助教角色、仅排课教务角色（无 course.grade）与在线课程灰度访问角色（course.access）
    await pool.query(
      `INSERT INTO public.auth_roles (code, name, kind, description, is_active)
       VALUES
         ('custom.course_ta', '课程助教', 'custom', '仅批改', TRUE),
         ('custom.course_ops', '课程教务', 'custom', '仅排课无批改权', TRUE),
         ('custom.course_gray', '在线课程灰度体验', 'custom', '仅开通前台在线课程灰度权限', TRUE)
       ON CONFLICT (code) DO NOTHING`
    );
    await pool.query(
      `INSERT INTO public.auth_role_permissions (role_code, permission)
       VALUES
         ('custom.course_ta', 'course.grade'),
         ('custom.course_ops', 'course.manage'),
         ('custom.course_gray', 'course.access')
       ON CONFLICT DO NOTHING`
    );

    const owner = await createUserAndLogin('owner_u', '站长老师', ['role.site_owner', 'role.system_admin']);
    const teacher1 = await createUserAndLogin('teacher1_u', '讲师甲', ['role.course_teacher']);
    const ta1 = await createUserAndLogin('ta1_u', '助教甲', ['custom.course_ta']);
    const pureManager = await createUserAndLogin('ops_mgr_u', '教务丙', ['custom.course_ops']);
    const studentA = await createUserAndLogin('stu_a', '学员小张', ['custom.course_gray', 'custom.paid_member'], {
      'custom.paid_member': new Date(Date.now() + 86400_000 * 30).toISOString(),
    });
    const studentB = await createUserAndLogin('stu_b', '学员小李', ['custom.course_gray', 'custom.paid_member'], {
      'custom.paid_member': new Date(Date.now() + 86400_000 * 30).toISOString(),
    });
    const freeUser = await createUserAndLogin('free_u', '免费灰度体验甲', ['custom.course_gray']);
    const nonGrayUser = await createUserAndLogin('nongray_u', '未开灰度普通用户', []);
    const guestCli = makeClient(baseUrl);

    // 基础课程 1（由讲师甲创建，付费会员课）与课程 2（由站长创建，用于跨课隔离测试）
    const c1Res = await teacher1.cli.post('/api/admin/courses', {
      title: '价值投资实战课',
      summary: '体系化财报与估值训练',
      accessLevel: 'paid_member',
      status: 'published',
    });
    assert.strictEqual(c1Res.status, 201);
    const course1Id = c1Res.data.course.id;

    // 站长给课程 1 添加助教甲与纯教务丙（manager）
    const addTa = await teacher1.cli.post(`/api/admin/courses/${course1Id}/staff`, {
      username: ta1.username,
      staffRole: 'grader',
      notifyOnSubmit: true,
    });
    assert.strictEqual(addTa.status, 201);
    const ta1StaffId = addTa.data.staff.id;

    const addPureMgr = await owner.cli.post(`/api/admin/courses/${course1Id}/staff`, {
      username: pureManager.username,
      staffRole: 'manager',
      notifyOnSubmit: true,
    });
    assert.strictEqual(addPureMgr.status, 201);

    const ch1Res = await teacher1.cli.post(`/api/admin/courses/${course1Id}/chapters`, { title: '第一章 基础框架' });
    assert.strictEqual(ch1Res.status, 201);
    const chapter1Id = ch1Res.data.chapter.id;

    // 课程 2（助教甲未被指派）
    const c2Res = await owner.cli.post('/api/admin/courses', {
      title: '可转债进阶课',
      accessLevel: 'paid_member',
      status: 'published',
    });
    const course2Id = c2Res.data.course.id;
    const ch2Res = await owner.cli.post(`/api/admin/courses/${course2Id}/chapters`, { title: '转债章节' });
    const l2Res = await owner.cli.post(`/api/admin/courses/${course2Id}/lessons`, {
      chapterId: ch2Res.data.chapter.id,
      title: '转债条款',
      status: 'published',
      assignmentMode: 'required',
      assignmentPromptMd: '分析一只转债条款',
    });
    const lesson2Id = l2Res.data.lesson.id;

    // =========================================================================
    // AC-01: B站多格式输入毒性夹具与 CSP
    // =========================================================================
    let lesson1Id = null;
    await check('AC-01 B站多格式输入毒性夹具与 CSP 精确放行', async () => {
      const badInputs = [
        '<iframe src="https://evil.com/x.html"></iframe>',
        'https://www.bilibili.com/video/av170001/',
        'https://b23.tv/abcdefg',
        'javascript:alert(1)',
        '<script>alert(1)</script>',
      ];
      for (const bad of badInputs) {
        const r = await teacher1.cli.post(`/api/admin/courses/${course1Id}/lessons`, {
          chapterId: chapter1Id,
          title: '非法视频测试',
          videoInput: bad,
        });
        assert.strictEqual(r.status, 400, `非法输入应返回 400，实际 ${r.status}: ${bad}`);
      }

      // 合法多 P 带起播秒 URL
      const okUrl = await teacher1.cli.post(`/api/admin/courses/${course1Id}/lessons`, {
        chapterId: chapter1Id,
        title: '第一讲：估值锚点与多 P 实操',
        status: 'published',
        isFreePreview: true,
        videoInput: 'https://www.bilibili.com/video/BV1GJ411x7h7/?p=3&t=60',
        videoDurationLabel: '22:15',
        lectureMarkdown: '## 核心讲义\n先看自由现金流。',
        assignmentMode: 'required',
        assignmentPromptMd: '请结合任意公司写出估值分析。',
      });
      assert.strictEqual(okUrl.status, 201);
      lesson1Id = okUrl.data.lesson.id;
      assert.strictEqual(okUrl.data.lesson.video_bvid, 'BV1GJ411x7h7');
      assert.strictEqual(okUrl.data.lesson.video_page, 3);
      assert.strictEqual(okUrl.data.lesson.video_start_sec, 60);

      // 合法官方 iframe 解析
      const okIframe = await teacher1.cli.post(`/api/admin/courses/${course1Id}/lessons`, {
        chapterId: chapter1Id,
        title: '第二讲：iframe解析测试',
        status: 'published',
        videoInput: '<iframe src="//player.bilibili.com/player.html?bvid=BV1xx411c7mD&p=2&t=45" allowfullscreen="true"></iframe>',
      });
      assert.strictEqual(okIframe.status, 201);
      assert.strictEqual(okIframe.data.lesson.video_bvid, 'BV1xx411c7mD');
      assert.strictEqual(okIframe.data.lesson.video_page, 2);
      assert.strictEqual(okIframe.data.lesson.video_start_sec, 45);

      // CSP 仅放行官方白名单域名，包含 https://player.bilibili.com 且无 frame-src *
      const detail = await studentA.cli.get(`/api/courses/${course1Id}/lessons/${lesson1Id}`);
      assert.strictEqual(detail.status, 200);
      const csp = String(detail.headers.get('content-security-policy') || '');
      assert.ok(csp.includes('frame-src') && csp.includes('https://player.bilibili.com'), 'CSP 必须放行 player.bilibili.com');
      assert.ok(!csp.includes('frame-src *'), 'CSP 不得放宽通配 frame-src');
      assert.strictEqual(detail.data.lesson.video.embedUrl, 'https://player.bilibili.com/player.html?bvid=BV1GJ411x7h7&p=3&autoplay=0&danmaku=0&t=60');
    });

    // =========================================================================
    // AC-02: 单调轮次、并发锁与目标轮次绑定（F-01）
    // =========================================================================
    let stuAHwId = null;
    let stuAImgId = null;
    await check('AC-02 单调轮次、行锁互斥、旧轮次拒写与幂等重放（F-01）', async () => {
      const up = await studentA.cli.uploadPng(await makePngBuffer(10, 20, 30));
      assert.strictEqual(up.status, 201);
      stuAImgId = up.data.id;

      // 首次提交 #1（同时并发重放同 clientRequestId）
      const reqId1 = 'ac02-submit-1';
      const md1 = `第一轮提交正文 ![图表](/api/courses/attachments/${stuAImgId})`;
      const [s1a, s1b] = await Promise.all([
        studentA.cli.post(`/api/courses/${course1Id}/lessons/${lesson1Id}/homework/submit`, {
          clientRequestId: reqId1,
          expectedStudentRevision: 0,
          contentMarkdown: md1,
        }),
        studentA.cli.post(`/api/courses/${course1Id}/lessons/${lesson1Id}/homework/submit`, {
          clientRequestId: reqId1,
          expectedStudentRevision: 0,
          contentMarkdown: md1,
        }),
      ]);
      assert.strictEqual(s1a.status, 200);
      assert.strictEqual(s1b.status, 200);
      assert.strictEqual(s1a.data.attemptNo, 1);
      assert.strictEqual(s1b.data.attemptNo, 1);
      stuAHwId = s1a.data.homework.id;

      // 同幂等键换内容 -> 409
      const dupBad = await studentA.cli.post(`/api/courses/${course1Id}/lessons/${lesson1Id}/homework/submit`, {
        clientRequestId: reqId1,
        expectedStudentRevision: s1a.data.homework.studentRevision,
        contentMarkdown: '篡改后的内容',
      });
      assert.strictEqual(dupBad.status, 409);

      // 核对通知条数未因幂等并发而翻倍（助教甲 1 条）
      const taNotif1 = await ta1.cli.get('/api/notifications');
      const taSubmitItems = taNotif1.data.items.filter((x) => x.target && x.target.kind === 'course_homework_workbench' && x.target.attemptNo === 1);
      assert.strictEqual(taSubmitItems.length, 1);

      // 撤回 #1（保留 withdrawn）-> 重交 #2（不撞唯一键）
      const wd1 = await studentA.cli.post(`/api/courses/${course1Id}/lessons/${lesson1Id}/homework/withdraw`, {
        targetAttemptNo: 1,
        expectedStudentRevision: s1a.data.homework.studentRevision,
      });
      assert.strictEqual(wd1.status, 200);
      assert.strictEqual(wd1.data.withdrawnAttemptNo, 1);
      assert.strictEqual(wd1.data.homework.status, 'draft');
      assert.strictEqual(wd1.data.homework.lastAllocatedAttemptNo, 1);

      const s2 = await studentA.cli.post(`/api/courses/${course1Id}/lessons/${lesson1Id}/homework/submit`, {
        clientRequestId: 'ac02-submit-2',
        expectedStudentRevision: wd1.data.homework.studentRevision,
        contentMarkdown: `第二轮重交正文 ![图表](/api/courses/attachments/${stuAImgId})`,
      });
      assert.strictEqual(s2.status, 200);
      assert.strictEqual(s2.data.attemptNo, 2);

      // 老师旧页面仍带 targetAttemptNo=1 保存草稿和发布批改 -> 一律 409 attempt_mismatch
      const staleDraft = await ta1.cli.put(`/api/admin/courses/homeworks/${stuAHwId}/draft`, {
        targetAttemptNo: 1,
        expectedTeacherDraftRevision: 0,
        teacherDraftMd: '旧页面批改草稿',
        teacherDraftResult: 'pass',
      });
      assert.strictEqual(staleDraft.status, 409);
      assert.strictEqual(staleDraft.data.code, 'attempt_mismatch');

      const staleGrade = await ta1.cli.post(`/api/admin/courses/homeworks/${stuAHwId}/grade`, {
        targetAttemptNo: 1,
        expectedTeacherDraftRevision: 0,
        reviewClientRequestId: 'ac02-stale-grade',
        reviewResult: 'pass',
        reviewMarkdown: '旧页面评语',
      });
      assert.strictEqual(staleGrade.status, 409);
      assert.strictEqual(staleGrade.data.code, 'attempt_mismatch');

      // 学生撤回 #2 与老师保存 #2 批改草稿真实并发抢行锁 -> 严格一胜一负（200 vs 409）
      const [raceWithdraw, raceTeacherDraft] = await Promise.all([
        studentA.cli.post(`/api/courses/${course1Id}/lessons/${lesson1Id}/homework/withdraw`, {
          targetAttemptNo: 2,
          expectedStudentRevision: s2.data.homework.studentRevision,
        }),
        ta1.cli.put(`/api/admin/courses/homeworks/${stuAHwId}/draft`, {
          targetAttemptNo: 2,
          expectedTeacherDraftRevision: 0,
          teacherDraftMd: '老师开始批改第2轮',
          teacherDraftResult: 'needs_revision',
        }),
      ]);
      const statuses = [raceWithdraw.status, raceTeacherDraft.status].sort((a, b) => a - b);
      assert.deepStrictEqual(statuses, [200, 409], `并发抢锁必须一胜一负，实际: ${statuses.join(',')}`);

      // 若学生赢了，重新提交第 3 轮供后续测试；若老师赢了，则当前活跃为第 2 轮
      if (raceWithdraw.status === 200) {
        const s3 = await studentA.cli.post(`/api/courses/${course1Id}/lessons/${lesson1Id}/homework/submit`, {
          clientRequestId: 'ac02-submit-3',
          expectedStudentRevision: raceWithdraw.data.homework.studentRevision,
          contentMarkdown: `第三轮提交正文 ![图表](/api/courses/attachments/${stuAImgId})`,
        });
        assert.strictEqual(s3.status, 200);
        assert.strictEqual(s3.data.attemptNo, 3);
      } else {
        // 老师锁单后，学生再次尝试撤回必返 409 review_in_progress
        const blockedWd = await studentA.cli.post(`/api/courses/${course1Id}/lessons/${lesson1Id}/homework/withdraw`, {
          targetAttemptNo: 2,
          expectedStudentRevision: s2.data.homework.studentRevision,
        });
        assert.strictEqual(blockedWd.status, 409);
        assert.strictEqual(blockedWd.data.code, 'review_in_progress');
      }
    });

    // =========================================================================
    // AC-04: 角色范围隔离、纯管理无批改权与跨课 ID 混用（F-03）
    // =========================================================================
    await check('AC-04 角色范围隔离、纯教务禁读学生作业与图、跨课 ID 混用与试看禁交（F-03）', async () => {
      // 学生 A 在课程 2 交一份作业
      const c2Sub = await studentA.cli.post(`/api/courses/${course2Id}/lessons/${lesson2Id}/homework/submit`, {
        clientRequestId: 'ac04-c2-sub',
        expectedStudentRevision: 0,
        contentMarkdown: '课程 2 作业内容',
      });
      assert.strictEqual(c2Sub.status, 200);
      const c2HwId = c2Sub.data.homework.id;

      // ① 助教甲仅指派课程 1 -> 访问课程 2 工作台列表/单份详情返 403；操作课程 1 收件与互看开关返 403
      const taCrossList = await ta1.cli.get(`/api/admin/courses/homeworks?courseId=${course2Id}`);
      assert.strictEqual(taCrossList.status, 403);
      const taCrossDetail = await ta1.cli.get(`/api/admin/courses/homeworks/${c2HwId}`);
      assert.strictEqual(taCrossDetail.status, 403);
      const taToggleSub = await ta1.cli.post(`/api/admin/courses/${course1Id}/lessons/${lesson1Id}/submission-state`, {
        submissionState: 'closed',
      });
      assert.strictEqual(taToggleSub.status, 403);
      const taTogglePeer = await ta1.cli.post(`/api/admin/courses/${course1Id}/lessons/${lesson1Id}/peer-share`, {
        peerShareState: 'shared',
      });
      assert.strictEqual(taTogglePeer.status, 403);

      // ② 纯教务丙（仅 course.manage 无 course.grade）-> 读作业工作台、作业详情、学生作业图片全拒绝
      const mgrList = await pureManager.cli.get('/api/admin/courses/homeworks');
      assert.strictEqual(mgrList.status, 403);
      const mgrDetail = await pureManager.cli.get(`/api/admin/courses/homeworks/${stuAHwId}`);
      assert.strictEqual(mgrDetail.status, 403);
      const mgrImg = await pureManager.cli.get(`/api/courses/attachments/${stuAImgId}`);
      assert.ok(mgrImg.status === 403 || mgrImg.status === 404, '纯教务无批改权必须被拒绝读取学生作业图片');

      // ③ 混传课程 1 的 courseId + 课程 2 的 lessonId -> 404
      const mixedLesson = await studentA.cli.get(`/api/courses/${course1Id}/lessons/${lesson2Id}`);
      assert.strictEqual(mixedLesson.status, 404);

      // ④ 灰度门禁：未登录游客 401，已登录未授权 course.access 返回 403 denied=permission
      const guestList = await guestCli.get('/api/courses');
      assert.strictEqual(guestList.status, 401, '灰度期未登录游客访问课程大厅必须返 401');
      const nonGrayList = await nonGrayUser.cli.get('/api/courses');
      assert.strictEqual(nonGrayList.status, 403, '灰度期未开通 course.access 的登录账号访问课程大厅必须返 403');
      assert.strictEqual(nonGrayList.data.denied, 'permission');
      const nonGrayLesson = await nonGrayUser.cli.get(`/api/courses/${course1Id}/lessons/${lesson1Id}`);
      assert.strictEqual(nonGrayLesson.status, 403, '灰度期未开通 course.access 的账号即使试看节也须返 403');

      // ⑤ 免费试看节：已开通灰度的免费用户可看视频与讲义，但交作业返 403
      const freeWatch = await freeUser.cli.get(`/api/courses/${course1Id}/lessons/${lesson1Id}`);
      assert.strictEqual(freeWatch.status, 200);
      assert.strictEqual(freeWatch.data.permissions.canSubmitHomework, false);
      const freeSub = await freeUser.cli.post(`/api/courses/${course1Id}/lessons/${lesson1Id}/homework/submit`, {
        clientRequestId: 'ac04-free-try',
        expectedStudentRevision: 0,
        contentMarkdown: '试看偷交',
      });
      assert.strictEqual(freeSub.status, 403);
    });

    // =========================================================================
    // AC-03 & AC-06: 收件/互看双状态分离、清零门禁、看答案防回流与双轨隐私开关
    // =========================================================================
    let revImg1Id = null;
    let revImg2Id = null;
    await check('AC-03 & AC-06 双状态分离、清零门禁、看答案防回流、互看摘要分流与双轨独立隐私开关', async () => {
      // ① submission_state='open' 直接开 shared -> 409
      const openShare = await teacher1.cli.post(`/api/admin/courses/${course1Id}/lessons/${lesson1Id}/peer-share`, {
        peerShareState: 'shared',
      });
      assert.strictEqual(openShare.status, 409);
      assert.strictEqual(openShare.data.code, 'cannot_share_while_active');

      // 截止收件（此时仍有学生 A 的 submitted 待批改作业）
      const closeRes = await teacher1.cli.post(`/api/admin/courses/${course1Id}/lessons/${lesson1Id}/submission-state`, {
        submissionState: 'closed',
        allowRevisionAfterClose: false,
      });
      assert.strictEqual(closeRes.status, 200);

      // ② closed 但仍有 submitted 待批改 -> 硬阻断 409（即使传 forceOverride 也必须拒！）
      const shareWithSubmitted = await teacher1.cli.post(`/api/admin/courses/${course1Id}/lessons/${lesson1Id}/peer-share`, {
        peerShareState: 'shared',
        forceOverrideUnfinishedRevision: true,
        overrideReason: '试图绕过未批改硬阻断',
      });
      assert.strictEqual(shareWithSubmitted.status, 409);
      assert.strictEqual(shareWithSubmitted.data.submittedCount, 1);

      // 老师批改学生 A：先打回订正，验证 needs_revision 默认阻断 + 显式例外审计
      const hwDetailNow = await ta1.cli.get(`/api/admin/courses/homeworks/${stuAHwId}`);
      const curAttempt = hwDetailNow.data.homework.activeAttemptNo;
      const curDraftRev = hwDetailNow.data.homework.teacherDraftRevision;

      const revUp1 = await ta1.cli.uploadPng(await makePngBuffer(200, 50, 50));
      assert.strictEqual(revUp1.status, 201);
      revImg1Id = revUp1.data.id;

      const gradeBack = await ta1.cli.post(`/api/admin/courses/homeworks/${stuAHwId}/grade`, {
        targetAttemptNo: curAttempt,
        expectedTeacherDraftRevision: curDraftRev,
        reviewClientRequestId: 'ac03-grade-needs-rev',
        reviewResult: 'needs_revision',
        reviewMarkdown: `请补充自由现金流测算 ![批注](/api/courses/attachments/${revImg1Id})`,
      });
      assert.strictEqual(gradeBack.status, 200);
      assert.strictEqual(gradeBack.data.homeworkStatus, 'needs_revision');

      // 存在 needs_revision 且未传 override -> 409
      const shareNeedRev = await teacher1.cli.post(`/api/admin/courses/${course1Id}/lessons/${lesson1Id}/peer-share`, {
        peerShareState: 'shared',
      });
      assert.strictEqual(shareNeedRev.status, 409);
      assert.strictEqual(shareNeedRev.data.canOverrideUnfinishedRevision, true);

      // 显式传 forceOverrideUnfinishedRevision + overrideReason -> 200 并写入审计日志
      const shareOverride = await teacher1.cli.post(`/api/admin/courses/${course1Id}/lessons/${lesson1Id}/peer-share`, {
        peerShareState: 'shared',
        forceOverrideUnfinishedRevision: true,
        overrideReason: '个别学员逾期弃交，先行开放已完结互看',
      });
      assert.strictEqual(shareOverride.status, 200);
      assert.strictEqual(shareOverride.data.lesson.peer_share_state, 'shared');
      const auditCheck = await pool.query(
        `SELECT action, detail FROM public.admin_audit_log WHERE action = 'course_lesson_peer_share' ORDER BY id DESC LIMIT 1`
      );
      assert.strictEqual(auditCheck.rowCount, 1);
      assert.ok(auditCheck.rows[0].detail.includes('个别学员逾期弃交'));

      // 切回私密并重新开放收件，让学生 A 提交订正并获优秀通过（含评语图 P1），再切回 closed + shared 测完整互看
      await teacher1.cli.post(`/api/admin/courses/${course1Id}/lessons/${lesson1Id}/peer-share`, { peerShareState: 'private' });
      // 验证切回私密不会自动把 submission_state 改回 open
      const lCheck = await pool.query('SELECT submission_state, peer_share_state FROM public.course_lessons WHERE id=$1', [lesson1Id]);
      assert.strictEqual(lCheck.rows[0].submission_state, 'closed');
      assert.strictEqual(lCheck.rows[0].peer_share_state, 'private');

      await teacher1.cli.post(`/api/admin/courses/${course1Id}/lessons/${lesson1Id}/submission-state`, { submissionState: 'open' });

      const stuADetail = await studentA.cli.get(`/api/courses/${course1Id}/lessons/${lesson1Id}`);
      const nextRev = stuADetail.data.myHomework.studentRevision;
      const longBody = '自由现金流折现分析结论：' + '详细推导过程。'.repeat(40) + ` ![作业附图](/api/courses/attachments/${stuAImgId})`;
      const subPass = await studentA.cli.post(`/api/courses/${course1Id}/lessons/${lesson1Id}/homework/submit`, {
        clientRequestId: 'ac03-submit-pass',
        expectedStudentRevision: nextRev,
        contentMarkdown: longBody,
      });
      assert.strictEqual(subPass.status, 200);
      const passedAttemptNo = subPass.data.attemptNo;

      const wbBeforePass = await ta1.cli.get(`/api/admin/courses/homeworks/${stuAHwId}`);
      const gradePass = await ta1.cli.post(`/api/admin/courses/homeworks/${stuAHwId}/grade`, {
        targetAttemptNo: passedAttemptNo,
        expectedTeacherDraftRevision: wbBeforePass.data.homework.teacherDraftRevision,
        reviewClientRequestId: 'ac03-grade-excellent',
        reviewResult: 'excellent',
        reviewMarkdown: `逻辑严密，优秀！![原版评语图P1](/api/courses/attachments/${revImg1Id})`,
      });
      assert.strictEqual(gradePass.status, 200);
      assert.strictEqual(gradePass.data.homeworkStatus, 'passed');
      assert.strictEqual(gradePass.data.gradeLevel, 'excellent');

      // 验证必做作业通过后自动将课程进度置为 completed
      const progRow = await pool.query(
        'SELECT state FROM public.course_lesson_progress WHERE lesson_id=$1 AND subject_id=$2::uuid',
        [lesson1Id, studentA.subjectId]
      );
      assert.strictEqual(progRow.rows[0].state, 'completed');

      // 截止收件并标准清零开放互看
      await teacher1.cli.post(`/api/admin/courses/${course1Id}/lessons/${lesson1Id}/submission-state`, { submissionState: 'closed' });
      const openCleanShare = await teacher1.cli.post(`/api/admin/courses/${course1Id}/lessons/${lesson1Id}/peer-share`, { peerShareState: 'shared' });
      assert.strictEqual(openCleanShare.status, 200);

      // 学员 B（未交作业）浏览互看列表 -> 验证摘要分流（<=150字 + imageCount，无 contentMarkdown，无图片 URL）
      const peerListRes = await studentB.cli.get(`/api/courses/${course1Id}/lessons/${lesson1Id}/peer-homeworks`);
      assert.strictEqual(peerListRes.status, 200);
      assert.strictEqual(peerListRes.data.items.length, 1);
      const card = peerListRes.data.items[0];
      assert.ok(card.contentSummary.length <= 150, '互看卡片摘要必须 <= 150 字');
      assert.strictEqual(card.imageCount, 1);
      assert.strictEqual(card.contentMarkdown, undefined);
      assert.ok(!JSON.stringify(card).includes('/api/courses/attachments/'), '互看列表严禁包含图片 URL');

      // 学员 B 按需查看单篇互看详情并读取图片（获取 ETag + 验证 304）
      const peerDetailRes = await studentB.cli.get(`/api/courses/${course1Id}/lessons/${lesson1Id}/peer-homeworks/${stuAHwId}`);
      assert.strictEqual(peerDetailRes.status, 200);
      assert.strictEqual(peerDetailRes.data.homework.latestReview.versionNo, 1);

      const imgRes1 = await studentB.cli.get(`/api/courses/attachments/${stuAImgId}`);
      assert.strictEqual(imgRes1.status, 200);
      const etag1 = imgRes1.headers.get('etag');
      assert.ok(etag1 && String(imgRes1.headers.get('cache-control')).includes('private'));
      const imgRes304 = await studentB.cli.get(`/api/courses/attachments/${stuAImgId}`, { 'if-none-match': etag1 });
      assert.strictEqual(imgRes304.status, 304);

      // AC-06 ①：学员 A 自助撤回分享 -> 学员 B 查列表消失、查详情和带旧 ETag 查图片实时返回 404
      const optOutOn = await studentA.cli.patch(`/api/courses/${course1Id}/lessons/${lesson1Id}/homework/peer-opt-out`, {
        studentOptOutPeerShare: true,
      });
      assert.strictEqual(optOutOn.status, 200);
      const peerListAfterOptOut = await studentB.cli.get(`/api/courses/${course1Id}/lessons/${lesson1Id}/peer-homeworks`);
      assert.strictEqual(peerListAfterOptOut.data.items.length, 0);
      const imgAfterOptOut = await studentB.cli.get(`/api/courses/attachments/${stuAImgId}`, { 'if-none-match': etag1 });
      assert.strictEqual(imgAfterOptOut.status, 404);

      // AC-06 ②：老师设 teacherHiddenFromPeers=true 后，学员尝试 optOut=false 绝不覆盖老师隐藏
      const teacherHide = await ta1.cli.patch(`/api/admin/courses/homeworks/${stuAHwId}/moderation`, {
        teacherHiddenFromPeers: true,
      });
      assert.strictEqual(teacherHide.status, 200);
      assert.strictEqual(teacherHide.data.teacherHiddenFromPeers, true);
      const stuTryUnhide = await studentA.cli.patch(`/api/courses/${course1Id}/lessons/${lesson1Id}/homework/peer-opt-out`, {
        studentOptOutPeerShare: false,
      });
      assert.strictEqual(stuTryUnhide.status, 200);
      assert.strictEqual(stuTryUnhide.data.teacherHiddenFromPeers, true);
      const peerStillHidden = await studentB.cli.get(`/api/courses/${course1Id}/lessons/${lesson1Id}/peer-homeworks`);
      assert.strictEqual(peerStillHidden.data.items.length, 0);
      // 恢复老师隐藏，供后续 AC-05 勘误测试
      await ta1.cli.patch(`/api/admin/courses/homeworks/${stuAHwId}/moderation`, { teacherHiddenFromPeers: false });

      // AC-03 ③：切回私密 -> 互看图立即 404 -> 重开收件 -> 看过公开答案的学员 B 被拦截 -> 负责人特批后成功提交且标 submittedAfterPeerView=true
      await teacher1.cli.post(`/api/admin/courses/${course1Id}/lessons/${lesson1Id}/peer-share`, { peerShareState: 'private' });
      const imgAfterPrivate = await studentB.cli.get(`/api/courses/attachments/${stuAImgId}`, { 'if-none-match': etag1 });
      assert.strictEqual(imgAfterPrivate.status, 404);

      await teacher1.cli.post(`/api/admin/courses/${course1Id}/lessons/${lesson1Id}/submission-state`, { submissionState: 'open' });
      const bBlocked = await studentB.cli.post(`/api/courses/${course1Id}/lessons/${lesson1Id}/homework/submit`, {
        clientRequestId: 'ac03-b-blocked',
        expectedStudentRevision: 0,
        contentMarkdown: '看过答案后的补交尝试',
      });
      assert.strictEqual(bBlocked.status, 409);
      assert.strictEqual(bBlocked.data.code, 'peer_answers_already_viewed');

      // 为学员 B 建空草稿行或直接特批（模拟负责人先给已创建主单特批；这里先插主单再经正式接口特批）
      const bHwInsert = await pool.query(
        `INSERT INTO public.course_homeworks (course_id, lesson_id, student_subject_id, student_username, status)
         VALUES ($1,$2,$3::uuid,$4,'draft') RETURNING id::text AS id`,
        [course1Id, lesson1Id, studentB.subjectId, studentB.username]
      );
      const bHwId = bHwInsert.rows[0].id;
      // 助教无权特批看答案重交（需 course manager）
      const taModBlocked = await ta1.cli.patch(`/api/admin/courses/homeworks/${bHwId}/moderation`, {
        allowSubmitAfterPeerView: true,
      });
      assert.strictEqual(taModBlocked.status, 403);
      // 课程负责人特批放行
      const mgrAllow = await teacher1.cli.patch(`/api/admin/courses/homeworks/${bHwId}/moderation`, {
        allowSubmitAfterPeerView: true,
      });
      assert.strictEqual(mgrAllow.status, 200);
      const bAllowedSub = await studentB.cli.post(`/api/courses/${course1Id}/lessons/${lesson1Id}/homework/submit`, {
        clientRequestId: 'ac03-b-allowed',
        expectedStudentRevision: 1,
        contentMarkdown: '经老师特批后的重做作业',
      });
      assert.strictEqual(bAllowedSub.status, 200);
      assert.strictEqual(bAllowedSub.data.homework.attempts[0].submittedAfterPeerView, true);

      // 批改完学员 B 并重新截止与开放互看，供 AC-05 测勘误版本可见性
      await ta1.cli.post(`/api/admin/courses/homeworks/${bHwId}/grade`, {
        targetAttemptNo: 1,
        expectedTeacherDraftRevision: 0,
        reviewClientRequestId: 'ac03-grade-b',
        reviewResult: 'pass',
        reviewMarkdown: '特批补交合格',
      });
      await teacher1.cli.post(`/api/admin/courses/${course1Id}/lessons/${lesson1Id}/submission-state`, { submissionState: 'closed' });
      await teacher1.cli.post(`/api/admin/courses/${course1Id}/lessons/${lesson1Id}/peer-share`, { peerShareState: 'shared' });
    });

    // =========================================================================
    // AC-05: 归档禁删、本人历史永久回看与评语不可变勘误（F-04）
    // =========================================================================
    await check('AC-05 归档禁删、评语不可变勘误版本隔离与会员过期/归档后本人永久回看（F-04）', async () => {
      // ① 已有作业记录的课时/章节/课程调 DELETE 一律 409
      assert.strictEqual((await teacher1.cli.del(`/api/admin/courses/${course1Id}/lessons/${lesson1Id}`)).status, 409);
      assert.strictEqual((await teacher1.cli.del(`/api/admin/courses/${course1Id}/chapters/${chapter1Id}`)).status, 409);
      assert.strictEqual((await teacher1.cli.del(`/api/admin/courses/${course1Id}`)).status, 409);

      // ② 老师对已通过作业追加勘误 v2（移除旧图 P1 换图 P2）；同时验证禁止降级为 needs_revision
      const hwBeforeErrata = await ta1.cli.get(`/api/admin/courses/homeworks/${stuAHwId}`);
      const passedAttNo = hwBeforeErrata.data.homework.latestPassedAttemptNo;
      const revUp2 = await ta1.cli.uploadPng(await makePngBuffer(40, 180, 90));
      assert.strictEqual(revUp2.status, 201);
      revImg2Id = revUp2.data.id;

      const downgrade = await ta1.cli.post(`/api/admin/courses/homeworks/${stuAHwId}/errata`, {
        targetAttemptNo: passedAttNo,
        expectedLatestReviewVersion: 1,
        reviewClientRequestId: 'ac05-errata-bad',
        reviewResult: 'needs_revision',
        reviewMarkdown: '试图降级',
      });
      assert.strictEqual(downgrade.status, 400);

      const errataOk = await ta1.cli.post(`/api/admin/courses/homeworks/${stuAHwId}/errata`, {
        targetAttemptNo: passedAttNo,
        expectedLatestReviewVersion: 1,
        reviewClientRequestId: 'ac05-errata-v2',
        reviewResult: 'excellent',
        reviewMarkdown: `勘误补充版 v2，替换新图 ![新版图P2](/api/courses/attachments/${revImg2Id})`,
      });
      assert.strictEqual(errataOk.status, 200);
      assert.strictEqual(errataOk.data.review.version_no, 2);
      assert.strictEqual(errataOk.data.review.revision_kind, 'errata');

      // 互看同学 B 仅看到最新勘误版 v2 与图 P2；请求已移除的旧评语图 P1 实时返 404！
      const peerAfterErrata = await studentB.cli.get(`/api/courses/${course1Id}/lessons/${lesson1Id}/peer-homeworks/${stuAHwId}`);
      assert.strictEqual(peerAfterErrata.status, 200);
      assert.strictEqual(peerAfterErrata.data.homework.latestReview.versionNo, 2);
      assert.strictEqual(peerAfterErrata.data.homework.latestReview.isErrata, true);
      assert.strictEqual((await studentB.cli.get(`/api/courses/attachments/${revImg2Id}`)).status, 200);
      assert.strictEqual((await studentB.cli.get(`/api/courses/attachments/${revImg1Id}`)).status, 404);

      // ③ 将课程与课时归档 archived 且令学员 A 会员过期 -> 原课时返 403 且零泄露，但 my-homeworks 永久可读全版评语与 P1/P2
      await teacher1.cli.patch(`/api/admin/courses/${course1Id}/lessons/${lesson1Id}`, { status: 'archived' });
      await teacher1.cli.patch(`/api/admin/courses/${course1Id}`, { status: 'archived' });
      await pool.query(
        `UPDATE public.auth_member_roles SET expires_at = now() - interval '1 day'
          WHERE subject_id = $1::uuid AND role_code = 'custom.paid_member'`,
        [studentA.subjectId]
      );

      const archivedLessonRes = await studentA.cli.get(`/api/courses/${course1Id}/lessons/${lesson1Id}`);
      assert.strictEqual(archivedLessonRes.status, 403);
      assert.strictEqual(archivedLessonRes.data.lesson, undefined);
      assert.strictEqual(archivedLessonRes.data.hasOwnHistoryHomework, true);

      const myList = await studentA.cli.get('/api/courses/my-homeworks');
      assert.strictEqual(myList.status, 200);
      assert.ok(myList.data.items.some((x) => x.id === stuAHwId));

      const myDetail = await studentA.cli.get(`/api/courses/my-homeworks/${stuAHwId}`);
      assert.strictEqual(myDetail.status, 200);
      const passedAtt = myDetail.data.homework.attempts.find((a) => a.attemptNo === passedAttNo);
      assert.strictEqual(passedAtt.reviews.length, 2, '学生本人历史必须完整保留 v1 和 v2 两版评语');
      assert.strictEqual((await studentA.cli.get(`/api/courses/attachments/${stuAImgId}`)).status, 200);
      assert.strictEqual((await studentA.cli.get(`/api/courses/attachments/${revImg1Id}`)).status, 200);
      assert.strictEqual((await studentA.cli.get(`/api/courses/attachments/${revImg2Id}`)).status, 200);
    });

    // =========================================================================
    // AC-07: 上传前置准入闸门与并发保护（F-05）
    // =========================================================================
    await check('AC-07 上传前置准入闸门（6路在途封顶429）、非法SVG/HTML拒绝与并发保护（F-05）', async () => {
      // SVG 与 HTML 伪造严格 400
      const svgRes = await studentA.cli.uploadPng(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), 'evil.svg');
      assert.strictEqual(svgRes.status, 400);
      const htmlRes = await studentA.cli.uploadPng(Buffer.from('<!DOCTYPE html><html><body>xss</body></html>'), 'evil.png');
      assert.strictEqual(htmlRes.status, 400);

      // 独立验证前置准入控制器：同时打入 10 路请求，超过 6 路立即 429 upload_busy 且不进入 multer/读流
      const ctrl = attachmentService.createUploadAdmissionController({ maxInflight: 6 });
      const gateApp = express();
      gateApp.post('/upload', ctrl.middleware, (req, res) => {
        setTimeout(() => res.status(201).json({ ok: true }), 120);
      });
      gateApp.get('/health', (req, res) => res.json({ ok: true }));
      const gateSrv = await new Promise((resolve) => {
        const s = gateApp.listen(0, '127.0.0.1', () => resolve(s));
      });
      const gateBase = 'http://127.0.0.1:' + gateSrv.address().port;
      try {
        const body = Buffer.alloc(1024, 1);
        const jobs = Array.from({ length: 10 }, () =>
          fetch(gateBase + '/upload', {
            method: 'POST',
            headers: { 'content-length': String(body.length) },
            body,
          }).then(async (r) => ({ status: r.status, data: await r.json() }))
        );
        const healthJob = fetch(gateBase + '/health').then((r) => r.status);
        const [uploadResults, healthStatus] = await Promise.all([Promise.all(jobs), healthJob]);
        const okCount = uploadResults.filter((r) => r.status === 201).length;
        const busyCount = uploadResults.filter((r) => r.status === 429 && r.data && r.data.code === 'upload_busy').length;
        assert.strictEqual(okCount, 6, `前 6 路放行，实际 ${okCount}`);
        assert.strictEqual(busyCount, 4, `超出 6 路的 4 路必须立即 429 upload_busy，实际 ${busyCount}`);
        assert.strictEqual(healthStatus, 200);
        // 请求结束后在途归零
        await new Promise((r) => setTimeout(r, 30));
        assert.strictEqual(ctrl.stats().inflight, 0);
      } finally {
        await new Promise((resolve) => gateSrv.close(resolve));
      }
    });

    // =========================================================================
    // AC-08: 草稿删图引用同步、保存与清理并发、删盘失败可重试（F-05）
    // =========================================================================
    await check('AC-08 草稿删图引用同步、摘牌并发保护与删盘失败两阶段可重试（F-05）', async () => {
      // 在课程 2 建一个新开放课时测草稿删图
      const l3Res = await owner.cli.post(`/api/admin/courses/${course2Id}/lessons`, {
        chapterId: ch2Res.data.chapter.id,
        title: '附件回收测试课时',
        status: 'published',
        assignmentMode: 'optional',
      });
      const l3Id = l3Res.data.lesson.id;

      const imgA = (await studentB.cli.uploadPng(await makePngBuffer(11, 22, 33))).data;
      const imgB = (await studentB.cli.uploadPng(await makePngBuffer(44, 55, 66))).data;

      // 存入草稿（含图 A、图 B）
      const d1 = await studentB.cli.put(`/api/courses/${course2Id}/lessons/${l3Id}/homework/draft`, {
        expectedStudentRevision: 0,
        draftMarkdown: `![A](${imgA.url}) ![B](${imgB.url})`,
      });
      assert.strictEqual(d1.status, 200);

      // 改草稿删掉图 B
      const d2 = await studentB.cli.put(`/api/courses/${course2Id}/lessons/${l3Id}/homework/draft`, {
        expectedStudentRevision: d1.data.homework.studentRevision,
        draftMarkdown: `只保留 ![A](${imgA.url})`,
      });
      assert.strictEqual(d2.status, 200);

      // 模拟图 B 满 48 小时未引用
      await pool.query(
        `UPDATE public.course_attachments SET unreferenced_since = now() - interval '49 hours' WHERE id = $1::bigint`,
        [imgB.id]
      );

      // 第一轮清理：注入 fs.unlink 抛 EIO -> 图 A 保持 active；图 B 保持 pending_delete 且 delete_attempts=1、last_delete_error 非空
      const purgeFail = await storageRetention.purgeStorageData({
        cleanupKnowledgeAttachments: false,
        selectionRunRetentionEnabled: false,
        pbProjectionReconcile: false,
        courseAttachmentUnlinkFn: async () => {
          const e = new Error('simulated disk error');
          e.code = 'EIO';
          throw e;
        },
      });
      assert.strictEqual(purgeFail.deletedCourseAttachments.failedFiles, 1);

      const stAfterFail = await pool.query(
        'SELECT id::text AS id, status, delete_attempts, last_delete_error FROM public.course_attachments WHERE id = ANY($1::bigint[]) ORDER BY id',
        [[imgA.id, imgB.id]]
      );
      const rowA = stAfterFail.rows.find((r) => r.id === imgA.id);
      const rowB = stAfterFail.rows.find((r) => r.id === imgB.id);
      assert.strictEqual(rowA.status, 'active');
      assert.strictEqual(rowB.status, 'pending_delete');
      assert.strictEqual(rowB.delete_attempts, 1);
      assert.ok(rowB.last_delete_error.includes('EIO'));

      // 并发保护：已被摘牌 pending_delete 的图 B，草稿尝试重新引用时立即返回 409 attachment_unavailable
      const rebindFail = await studentB.cli.put(`/api/courses/${course2Id}/lessons/${l3Id}/homework/draft`, {
        expectedStudentRevision: d2.data.homework.studentRevision,
        draftMarkdown: `试图恢复已摘牌图 ![B](${imgB.url})`,
      });
      assert.strictEqual(rebindFail.status, 409);
      assert.strictEqual(rebindFail.data.code, 'attachment_unavailable');

      // 第二轮清理：恢复正常 unlink -> 图 B 成功置 deleted 且物理文件被删除
      const bMeta = await pool.query('SELECT storage_key FROM public.course_attachments WHERE id=$1::bigint', [imgB.id]);
      const bPath = path.join(uploadDir, bMeta.rows[0].storage_key);
      assert.ok(fs.existsSync(bPath), 'EIO 失败时文件仍在盘上');

      const purgeOk = await storageRetention.purgeStorageData({
        cleanupKnowledgeAttachments: false,
        selectionRunRetentionEnabled: false,
        pbProjectionReconcile: false,
      });
      assert.strictEqual(purgeOk.deletedCourseAttachments.deletedFiles, 1);
      const rowBAfter = (await pool.query('SELECT status, last_delete_error FROM public.course_attachments WHERE id=$1::bigint', [imgB.id])).rows[0];
      assert.strictEqual(rowBAfter.status, 'deleted');
      assert.strictEqual(rowBAfter.last_delete_error, '');
      assert.ok(!fs.existsSync(bPath), '二轮重试后物理文件应被删除');
    });

    // =========================================================================
    // AC-09: NAS 课程图片备份导出与隔离恢复演练（F-05）
    // =========================================================================
    await check('AC-09 NAS 课程附件整组打包导出、隔离恢复校验与 HTTP 读回（F-05）', async () => {
      // 核对生产导出脚本包含 course-uploads
      const scriptText = fs.readFileSync(path.join(__dirname, '..', '..', 'deploy', 'portfolio-backup-export.sh'), 'utf8');
      assert.ok(scriptText.includes('course-uploads'), 'portfolio-backup-export.sh 必须纳入 course-uploads');

      // 构造模拟数据根目录含 feedback-uploads + course-uploads，使用 tar 整组打包并解压至全新恢复目录
      const simDataRoot = path.join(tempRoot, 'sim-data');
      const simFbDir = path.join(simDataRoot, 'feedback-uploads');
      const simCourseDir = path.join(simDataRoot, 'course-uploads');
      fs.mkdirSync(simFbDir, { recursive: true });
      fs.mkdirSync(simCourseDir, { recursive: true });
      for (const fname of fs.readdirSync(uploadDir)) {
        fs.copyFileSync(path.join(uploadDir, fname), path.join(simCourseDir, fname));
      }
      fs.writeFileSync(path.join(simFbDir, 'sample-fb.webp'), Buffer.from('fb-sample'));

      const archiveFile = path.join(tempRoot, 'attachments.tar.gz');
      execFileSync('tar', ['-czf', archiveFile, '-C', simDataRoot, 'feedback-uploads', 'course-uploads']);

      const restoredRoot = path.join(tempRoot, 'restored-data');
      fs.mkdirSync(restoredRoot, { recursive: true });
      execFileSync('tar', ['-xzf', archiveFile, '-C', restoredRoot]);

      // 逐行对账隔离库中全部 active 课程附件：文件存在、byte_size、sha256 100% 匹配
      const activeRows = (await pool.query(
        `SELECT id::text AS id, storage_key, byte_size, sha256 FROM public.course_attachments WHERE status = 'active'`
      )).rows;
      assert.ok(activeRows.length >= 3);
      for (const row of activeRows) {
        const fp = path.join(restoredRoot, 'course-uploads', row.storage_key);
        assert.ok(fs.existsSync(fp), `恢复目录缺少附件文件: ${row.storage_key}`);
        const buf = fs.readFileSync(fp);
        assert.strictEqual(buf.length, row.byte_size, `字节数不匹配: ${row.id}`);
        const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
        assert.strictEqual(actualSha, row.sha256, `SHA-256 不匹配: ${row.id}`);
      }
      assert.ok(fs.existsSync(path.join(restoredRoot, 'feedback-uploads', 'sample-fb.webp')));

      // 切换 COURSE_UPLOAD_DIR 到恢复目录并通过真实 HTTP 读取有效 WebP
      process.env.COURSE_UPLOAD_DIR = path.join(restoredRoot, 'course-uploads');
      const readRestored = await studentA.cli.get(`/api/courses/attachments/${stuAImgId}`);
      assert.strictEqual(readRestored.status, 200);
      assert.strictEqual(readRestored.headers.get('content-type'), 'image/webp');
      assert.ok(Buffer.isBuffer(readRestored.data) && readRestored.data.length > 0);
      process.env.COURSE_UPLOAD_DIR = uploadDir;
    });

    // =========================================================================
    // AC-10: 轮次深链通知、偏好开关与失效标题脱敏
    // =========================================================================
    await check('AC-10 轮次深链通知、提醒偏好开关与失效/撤权标题脱敏', async () => {
      // ① 检查学生 A 收到的批改通知深链携带精确 attempt 参数
      const stuNotifs = await studentA.cli.get('/api/notifications');
      assert.strictEqual(stuNotifs.status, 200);
      const reviewItems = stuNotifs.data.items.filter((x) => x.target && x.target.kind === 'course_homework_review');
      assert.ok(reviewItems.length >= 2, '应包含打回与通过/勘误多条批改通知');
      assert.ok(reviewItems.every((x) => x.target.path.includes('attempt=') && x.target.path.includes('notification=')));

      // ② 助教甲通过真实接口关闭 courseHomeworkSubmitted 开关 -> 新提交不增未读
      const prefGet = await ta1.cli.get('/api/notifications/preferences');
      assert.strictEqual(prefGet.status, 200);
      assert.strictEqual(prefGet.data.courseHomeworkSubmitted, true);
      const prefSave = await ta1.cli.put('/api/notifications/preferences', {
        articleComment: true,
        commentReply: true,
        commentMention: true,
        feedbackImplemented: true,
        courseHomeworkReviewed: true,
        courseHomeworkSubmitted: false,
        version: prefGet.data.version,
      });
      assert.strictEqual(prefSave.status, 200);
      assert.strictEqual(prefSave.data.courseHomeworkSubmitted, false);

      // 恢复课程 1 为 published 并新建课时 4 验证偏好关闭不投递、开启再撤回/移出人员失效标题脱敏
      await teacher1.cli.patch(`/api/admin/courses/${course1Id}`, { status: 'published' });
      const l4 = (await teacher1.cli.post(`/api/admin/courses/${course1Id}/lessons`, {
        chapterId: chapter1Id,
        title: '涉密课程标题绝不能泄露',
        status: 'published',
        assignmentMode: 'optional',
      })).data.lesson;

      const taUnreadBefore = (await ta1.cli.get('/api/notifications/unread-count')).data.total;
      const subPrefOff = await studentB.cli.post(`/api/courses/${course1Id}/lessons/${l4.id}/homework/submit`, {
        clientRequestId: 'ac10-pref-off',
        expectedStudentRevision: 0,
        contentMarkdown: '测试关闭提醒偏好',
      });
      assert.strictEqual(subPrefOff.status, 200);
      const taUnreadAfter = (await ta1.cli.get('/api/notifications/unread-count')).data.total;
      assert.strictEqual(taUnreadAfter, taUnreadBefore, '关闭 courseHomeworkSubmitted 偏好后不应新增未读');

      // 重新开启助教甲偏好并撤回再提交新轮次 -> 验证通知到达 -> 再将助教甲移出课程工作人员 -> 失效脱敏标题
      await ta1.cli.put('/api/notifications/preferences', {
        articleComment: true,
        commentReply: true,
        commentMention: true,
        feedbackImplemented: true,
        courseHomeworkReviewed: true,
        courseHomeworkSubmitted: true,
        version: prefSave.data.version,
      });
      const wd4 = await studentB.cli.post(`/api/courses/${course1Id}/lessons/${l4.id}/homework/withdraw`, {
        targetAttemptNo: 1,
        expectedStudentRevision: subPrefOff.data.homework.studentRevision,
      });
      assert.strictEqual(wd4.status, 200);

      const sub2 = await studentB.cli.post(`/api/courses/${course1Id}/lessons/${l4.id}/homework/submit`, {
        clientRequestId: 'ac10-for-remove',
        expectedStudentRevision: wd4.data.homework.studentRevision,
        contentMarkdown: '用于测试移出工作人员失效脱敏',
      });
      assert.strictEqual(sub2.status, 200);
      const taUnreadWithNotice = (await ta1.cli.get('/api/notifications/unread-count')).data.total;
      assert.strictEqual(taUnreadWithNotice, taUnreadBefore + 1);

      // 讲师甲将助教甲移出课程 1 工作人员 -> 未读立即扣减且失效通知标题替换为中性文案、正文为空、target='none'
      const rmRes = await teacher1.cli.del(`/api/admin/courses/${course1Id}/staff/${ta1StaffId}`);
      assert.strictEqual(rmRes.status, 200);
      assert.ok(rmRes.data.invalidatedNotifications >= 1);

      const taUnreadAfterRm = (await ta1.cli.get('/api/notifications/unread-count')).data.total;
      assert.strictEqual(taUnreadAfterRm, 0, '被移出课程后该课所有未读工作台通知须立即失效扣减');

      const taListAfterRm = await ta1.cli.get('/api/notifications');
      const invalidatedCourseItems = taListAfterRm.data.items.filter((x) => x.invalidated);
      assert.ok(invalidatedCourseItems.length >= 1);
      invalidatedCourseItems.forEach((item) => {
        assert.strictEqual(item.title, '课程作业动态已更新', '失效课程通知必须替换为中性标题');
        assert.strictEqual(item.body, '', '失效课程通知正文必须为空');
        assert.strictEqual(item.unavailable, true);
        assert.deepStrictEqual(item.target, { kind: 'none' });
      });
    });

    // =========================================================================
    // AC-11: 反馈 #218 站内人员下拉搜索接口权限边界、昵称/用户名匹配与脱敏过滤
    // =========================================================================
    await check('AC-11 站内人员下拉搜索：仅 course.admin_all/course.manage 可调、脱敏字段、禁用过滤与通配符转义', async () => {
      // 为 studentA 设置中文昵称，并注册一名禁用用户验证过滤
      await pool.query(`UPDATE public.users SET nickname = '学员小张' WHERE username = $1`, [studentA.username]);
      await registerUser('disabled_crs_u', hashPwd('TestPass123!'), []);
      await pool.query(`UPDATE public.users SET nickname = '禁用测试账号', status = 'disabled' WHERE username = 'disabled_crs_u'`);

      // 1) 未登录游客 -> 401
      const anonSearch = await guestCli.get('/api/admin/courses/users?q=stu');
      assert.strictEqual(anonSearch.status, 401, '未登录访问人员搜索必须返回 401');

      // 2) 普通学员 -> 403
      const stuSearch = await studentA.cli.get('/api/admin/courses/users?q=stu');
      assert.strictEqual(stuSearch.status, 403, '普通学员访问人员搜索必须返回 403');

      // 3) 纯助教（仅 course.grade，无 course.manage）-> 403
      const taSearch = await ta1.cli.get('/api/admin/courses/users?q=stu');
      assert.strictEqual(taSearch.status, 403, '仅批改助教不得枚举站内用户');

      // 4) 课程管理员（course.manage）按昵称与用户名模糊搜索 -> 200 且仅返回最小字段
      const byNick = await teacher1.cli.get('/api/admin/courses/users?q=' + encodeURIComponent('小张'));
      assert.strictEqual(byNick.status, 200);
      assert.ok(Array.isArray(byNick.data.items) && byNick.data.items.length >= 1, '按昵称应命中对应站内活跃账号');
      const hitA = byNick.data.items.find((x) => x.username === studentA.username);
      assert.ok(hitA && hitA.nickname === '学员小张', '应命中 studentA 并返回中文昵称');
      assert.deepStrictEqual(Object.keys(hitA).sort(), ['nickname', 'username'], '仅允许返回最小脱敏字段 username/nickname');

      const byUname = await teacher1.cli.get('/api/admin/courses/users?q=stu_a');
      assert.strictEqual(byUname.status, 200);
      assert.ok(byUname.data.items.some((x) => x.username === studentA.username), '按用户名应命中 studentA');

      // 5) 全局管理员空关键词拉取下拉首屏 -> 不含禁用账号，上限 <= 30
      const listAll = await owner.cli.get('/api/admin/courses/users?limit=99');
      assert.strictEqual(listAll.status, 200);
      assert.ok(listAll.data.items.length >= 1 && listAll.data.items.length <= 30, '返回数量应受上限 30 约束');
      assert.strictEqual(
        listAll.data.items.some((x) => x.username === 'disabled_crs_u'),
        false,
        '禁用状态账号不得出现在站内人员下拉列表中'
      );

      // 6) LIKE 通配符转义：% 不应匹配全表
      const wildcard = await teacher1.cli.get('/api/admin/courses/users?q=%25%25%25');
      assert.strictEqual(wildcard.status, 200);
      assert.strictEqual(wildcard.data.items.length, 0, 'LIKE 通配符 % 必须转义，不得当作通配符扫全表');
    });

    // =========================================================================
    // 系统设置「全站展示在线课程（courses_public）」开关全链路与灰度回退回归
    // =========================================================================
    await check('系统设置 courses_public 开关：权限校验、/api/me 与 /api/config 同源下发、游客/普通用户放行与单课门槛保底、关闭回退灰度', async () => {
      lazyAdminRouter = require('../routes/admin');
      // 准备一节免费试看课与一节非试看付费课（均挂在已发布的付费会员课 course1Id 下）
      const previewLessonRes = await teacher1.cli.post(`/api/admin/courses/${course1Id}/lessons`, {
        chapterId: chapter1Id,
        title: '全站展示试看导学',
        status: 'published',
        isFreePreview: true,
        assignmentMode: 'none',
        lectureMarkdown: '试看公开讲义正文',
      });
      assert.strictEqual(previewLessonRes.status, 201);
      const previewLessonId = previewLessonRes.data.lesson.id;

      const paidOnlyLessonRes = await teacher1.cli.post(`/api/admin/courses/${course1Id}/lessons`, {
        chapterId: chapter1Id,
        title: '付费会员专属深研',
        status: 'published',
        isFreePreview: false,
        assignmentMode: 'optional',
        lectureMarkdown: '付费专享私密讲义',
      });
      assert.strictEqual(paidOnlyLessonRes.status, 201);
      const paidOnlyLessonId = paidOnlyLessonRes.data.lesson.id;

      // 1) 默认关闭态：settings / me / config 全部返回关闭，游客 401、无灰度权限用户 403
      const initSettings = await owner.cli.get('/api/admin/settings');
      assert.strictEqual(initSettings.status, 200);
      assert.strictEqual(initSettings.data.courses_public, '0', '默认 courses_public 应为 0');
      const initGuestMe = await guestCli.get('/api/me');
      assert.strictEqual(initGuestMe.status, 200);
      assert.strictEqual(initGuestMe.data.username, null);
      assert.strictEqual(initGuestMe.data.siteFeatures && initGuestMe.data.siteFeatures.coursesPublic, false);
      const initCfg = await guestCli.get('/api/config');
      assert.strictEqual(initCfg.status, 200);
      assert.strictEqual(initCfg.data.coursesPublic, false);

      // 2) 无 settings.write 权限（讲师）修改 courses_public -> 403 且零写入
      const deniedPut = await teacher1.cli.put('/api/admin/settings', { courses_public: true });
      assert.strictEqual(deniedPut.status, 403, '无 settings.write 权限不得修改 courses_public');
      assert.strictEqual((await owner.cli.get('/api/admin/settings')).data.courses_public, '0');

      // 3) 管理员开启 courses_public = true -> 同事务落库并记录审计，/api/me 与 /api/config 实时生效
      const openPut = await owner.cli.put('/api/admin/settings', { courses_public: true });
      assert.strictEqual(openPut.status, 200);
      assert.strictEqual((await owner.cli.get('/api/admin/settings')).data.courses_public, '1');

      const auditRows = await pool.query(
        `SELECT action, detail FROM public.admin_audit_log WHERE action = 'settings_update' ORDER BY id DESC LIMIT 1`
      );
      assert.ok(auditRows.rows.length === 1 && auditRows.rows[0].detail.includes('courses_public'), '修改 courses_public 必须写入审计日志');

      const openGuestMe = await guestCli.get('/api/me');
      assert.strictEqual(openGuestMe.data.username, null);
      assert.strictEqual(openGuestMe.data.siteFeatures && openGuestMe.data.siteFeatures.coursesPublic, true);
      const openUserMe = await nonGrayUser.cli.get('/api/me');
      assert.strictEqual(openUserMe.data.siteFeatures && openUserMe.data.siteFeatures.coursesPublic, true);
      const openCfg = await guestCli.get('/api/config');
      assert.strictEqual(openCfg.data.coursesPublic, true);

      // 4) 开启全站展示后：游客可浏览课程大厅、目录与免费试看节，但非试看付费节仍 403，需登录路由仍 401
      const gList = await guestCli.get('/api/courses');
      assert.strictEqual(gList.status, 200, '全站展示开启后游客应可浏览课程大厅');
      assert.ok(Array.isArray(gList.data.items) && gList.data.items.some((c) => String(c.id) === String(course1Id)));

      const gCourse = await guestCli.get(`/api/courses/${course1Id}`);
      assert.strictEqual(gCourse.status, 200, '全站展示开启后游客应可浏览已发布课程目录');

      const gPreview = await guestCli.get(`/api/courses/${course1Id}/lessons/${previewLessonId}`);
      assert.strictEqual(gPreview.status, 200, '全站展示开启后游客应可看免费试看课时');
      assert.ok(gPreview.data.lesson.lectureMarkdown.includes('试看公开讲义正文'));

      const gPaidOnly = await guestCli.get(`/api/courses/${course1Id}/lessons/${paidOnlyLessonId}`);
      assert.strictEqual(gPaidOnly.status, 403, '全站展示开启后游客访问非试看付费课时仍必须 403');
      assert.strictEqual(gPaidOnly.data.code, 'lesson_access_denied');

      assert.strictEqual((await guestCli.get('/api/courses/my-homeworks')).status, 401, '游客访问我的作业仍须 401');
      assert.strictEqual(
        (await guestCli.post(`/api/courses/${course1Id}/lessons/${paidOnlyLessonId}/homework/submit`, {
          clientRequestId: 'guest-public-try',
          expectedStudentRevision: 0,
          contentMarkdown: '游客越权提交',
        })).status,
        401,
        '游客提交作业仍须 401'
      );

      // 5) 开启全站展示后：无 course.access 普通登录用户可浏览大厅/我的作业/试看节，但单课付费门槛仍严格生效
      assert.strictEqual((await nonGrayUser.cli.get('/api/courses')).status, 200);
      assert.strictEqual((await nonGrayUser.cli.get('/api/courses/my-homeworks')).status, 200);
      assert.strictEqual((await nonGrayUser.cli.get(`/api/courses/${course1Id}/lessons/${previewLessonId}`)).status, 200);
      const nonGrayPaid = await nonGrayUser.cli.get(`/api/courses/${course1Id}/lessons/${paidOnlyLessonId}`);
      assert.strictEqual(nonGrayPaid.status, 403, '普通登录用户无会员资格看非试看付费课仍必须 403');
      assert.strictEqual(nonGrayPaid.data.code, 'lesson_access_denied');

      // 6) 管理员关闭 courses_public = false -> 立即回退灰度门禁
      const closePut = await owner.cli.put('/api/admin/settings', { courses_public: false });
      assert.strictEqual(closePut.status, 200);
      assert.strictEqual((await owner.cli.get('/api/admin/settings')).data.courses_public, '0');
      assert.strictEqual((await guestCli.get('/api/me')).data.siteFeatures.coursesPublic, false);
      assert.strictEqual((await guestCli.get('/api/courses')).status, 401, '关闭后游客应立即恢复 401');
      const backGray = await nonGrayUser.cli.get('/api/courses');
      assert.strictEqual(backGray.status, 403, '关闭后无灰度权限用户应立即恢复 403');
      assert.strictEqual(backGray.data.denied, 'permission');
    });

    const failed = results.filter((r) => !r.ok);
    console.log(`\n在线课程跨层回归完成：${results.length - failed.length} 通过 / ${failed.length} 失败`);
    if (failed.length) process.exitCode = 1;
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (dbModule && dbModule.pool) await dbModule.pool.end().catch(() => {});
    await adminClient.query(`DROP DATABASE IF EXISTS "${tempDbName}" WITH (FORCE)`).catch(() => {});
    await adminClient.end().catch(() => {});
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch (_) {}
  }
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});

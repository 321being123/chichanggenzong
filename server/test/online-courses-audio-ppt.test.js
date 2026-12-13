'use strict';

// ========== 在线课程第三阶段（音频+2K PPT 同步课、随堂盲盒卷与课后问答）跨层回归验收（AC-11～AC-16，2026-12-13） ==========
// 契约：docs/在线课程与作业批改研发方案_20261205.md §9.5。
// 隔离：使用 createMigratedDatabase 临时隔离 PostgreSQL 库 + 临时 COURSE_MEDIA_DIR，
// 走真实 Express 路由 -> Service -> Repository -> PostgreSQL 跨层接缝及真实 client.js + projectModal 前端接缝。
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { JSDOM } = require('jsdom');

const { Client } = require('pg');

require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

const { testDatabaseConfig } = require('./lib/testDatabase');
const { createMigratedDatabase } = require('./helpers/migrated-database');
const {
  assertSettledUI,
} = require('./helpers/regression-harness');

const ROOT_DIR = path.resolve(__dirname, '..', '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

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

// 构造合法 STORED ZIP Buffer（零外部依赖，精确可控用于正向与毒性 Zip Slip 夹具）
function buildZipBuffer(fileMap) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const [name, contentRaw] of Object.entries(fileMap)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(contentRaw) ? contentRaw : Buffer.from(String(contentRaw), 'utf8');
    const crc = crc32(dataBuf);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8); // STORED
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc >>> 0, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, dataBuf);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc >>> 0, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + dataBuf.length;
  }
  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(Object.keys(fileMap).length, 8);
  eocd.writeUInt16LE(Object.keys(fileMap).length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makeValidCoursePackZip() {
  const manifest = {
    schemaVersion: 'cunzai-course-pack/v1',
    lesson: { id: 'smart-investor-01', series: '《聪明的投资者》系列课', title: '区分投资与投机', durationSec: 20.0 },
    audio: {
      format: 'fmp4-hls',
      codec: 'audio/mp4; codecs="mp4a.40.2"',
      durationSec: 20.0,
      init: 'audio/init.czs',
      playlist: 'audio/playlist.m3u8',
      segmentCount: 2,
      segments: [
        { index: 0, file: 'audio/seg_0000.czs', startSec: 0, durationSec: 10, endSec: 10, bytes: 16 },
        { index: 1, file: 'audio/seg_0001.czs', startSec: 10, durationSec: 10, endSec: 20, bytes: 16 },
      ],
    },
    slides: [
      { index: 1, startSec: 0, endSec: 10, title: '开篇：区分投资与投机', image: 'slides/slide_01.webp', thumb: 'thumbs/thumb_01.webp' },
      { index: 2, startSec: 10, endSec: 20, title: '掷骰子游戏', image: 'slides/slide_02.webp', thumb: 'thumbs/thumb_02.webp' },
    ],
    exercises: [
      {
        id: 'ex_1_inventory',
        triggerSec: 5,
        slideIndex: 1,
        badge: '随堂练习 1 / 2',
        title: '盘点你做过的投资',
        type: 'checklist',
        prompt: '请勾选你做过的投资：',
        options: ['买基金', '余额宝', '股票'],
        allowOther: true,
      },
      {
        id: 'ex_2_dice',
        triggerSec: 12,
        slideIndex: 2,
        badge: '随堂练习 2 / 2',
        title: '掷骰子游戏',
        type: 'dice_game',
        prompt: '请凭判断作答：',
        variants: [
          { key: 'A', label: 'A 卷（9元版）', desc: '1/2点赢9元，3/4/5/6点输5元', expected: '期望 -0.33 元' },
          { key: 'B', label: 'B 卷（10元版）', desc: '1/2点赢10元，3/4/5/6点输5元', expected: '期望 0 元' },
          { key: 'C', label: 'C 卷（11元版）', desc: '1/2点赢11元，3/4/5/6点输5元', expected: '期望 +0.33 元' },
        ],
        choices: ['玩', '不玩'],
      },
    ],
    transcript: [
      { id: 1, startSec: 0, endSec: 10, slideIndex: 1, text: '今天讲区分投资与投机。' },
      { id: 2, startSec: 10, endSec: 20, slideIndex: 2, text: '大家看一下掷骰子游戏。' },
    ],
    handoutMarkdown: '## 一、开篇\n\n![行情图](assets/chart.png)\n\n正文内容。',
    handoutAnchors: [{ heading: '一、开篇', startSec: 0, slideIndex: 1 }],
  };

  return buildZipBuffer({
    'manifest.json': JSON.stringify(manifest),
    'audio/init.czs': Buffer.from('FAKE_INIT_BOX_00'),
    'audio/seg_0000.czs': Buffer.from('FAKE_SEG_DATA_00'),
    'audio/seg_0001.czs': Buffer.from('FAKE_SEG_DATA_01'),
    'audio/playlist.m3u8': '#EXTM3U\n',
    'slides/slide_01.webp': Buffer.from('RIFF0000WEBPVP8L01'),
    'slides/slide_02.webp': Buffer.from('RIFF0000WEBPVP8L02'),
    'thumbs/thumb_01.webp': Buffer.from('RIFF0000WEBPVP8_01'),
    'thumbs/thumb_02.webp': Buffer.from('RIFF0000WEBPVP8_02'),
    'assets/chart.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  });
}

function makeMultipartZip(zipBuf, filename = 'pack.zip', extraFields = {}) {
  const boundary = '----CoursePackBoundary' + crypto.randomBytes(6).toString('hex');
  const parts = [];
  for (const [k, v] of Object.entries(extraFields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/zip\r\n\r\n`));
  parts.push(zipBuf);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return {
    body: Buffer.concat(parts),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

async function main() {
  const tempDbName = 'migtest_course_audio_ppt_' + Date.now() + '_' + process.pid;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'course-audio-ppt-test-'));
  const mediaDir = path.join(tempRoot, 'course-media');
  fs.mkdirSync(mediaDir, { recursive: true });

  process.env.COURSE_MEDIA_DIR = mediaDir;
  process.env.COURSE_UPLOAD_DIR = path.join(tempRoot, 'course-uploads');
  fs.mkdirSync(process.env.COURSE_UPLOAD_DIR, { recursive: true });

  const adminClient = new Client({ ...testDatabaseConfig(), connectionTimeoutMillis: 10000 });
  await adminClient.connect();
  let server = null;
  let pool = null;

  try {
    await createMigratedDatabase(adminClient, tempDbName);

    const db = require('../db');
    pool = db.pool;
    const { hashPwd, registerUser } = db;
    const accessControl = require('../services/accessControl');
    const adminCourseService = require('../application/adminCourseService');
    const { securityHeaders } = require('../middleware/security');
    const { errorHandler } = require('../middleware/errorHandler');
    const courseRoutes = require('../routes/courses');
    const adminCourseRoutes = require('../routes/adminCourses');
    const notificationService = require('../services/notificationService');

    await accessControl.syncBuiltinRoles();

    await pool.query(
      `INSERT INTO public.auth_roles (code, name, kind, description, is_active)
       VALUES ('custom.paid_member', '付费社群会员', 'custom', '测试付费社群会员', TRUE)
       ON CONFLICT (code) DO UPDATE SET is_active = TRUE`
    );

    // 构造隔离测试用户（管理员/课程负责人、纯批改助教、付费学员A、付费学员B、非会员学员C）
    async function createUser(username, nickname, roles) {
      await registerUser(username, hashPwd('TestPass123!'), { nickname });
      const uRes = await pool.query(
        'SELECT username, role, status, auth_version, permissions, subject_id::text AS subject_identity FROM public.users WHERE username=$1',
        [username]
      );
      const userRow = uRes.rows[0];
      const subId = userRow.subject_identity;
      for (const r of roles) {
        const exp = r === 'custom.paid_member' ? new Date(Date.now() + 86400_000 * 30).toISOString() : null;
        await pool.query(
          `INSERT INTO public.auth_member_roles (username, subject_id, role_code, source, expires_at)
           VALUES ($1, $2::uuid, $3, $4, $5)
           ON CONFLICT (subject_id, role_code) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
          [username, subId, r, r === 'custom.paid_member' ? 'membership' : 'manual', exp]
        );
      }
      await accessControl.attachAccess(userRow);
      userRow.nickname = nickname;
      userRow.subjectId = subId;
      return userRow;
    }

    // 创建纯批改助教角色（仅有 course.grade + course.access，无 course.manage）
    await pool.query(
      `INSERT INTO public.auth_roles (code, name, kind, description, is_active)
       VALUES ('custom.test_grader_only', '测试纯助教', 'custom', '仅批改', TRUE) ON CONFLICT (code) DO NOTHING`
    );
    await pool.query(
      `INSERT INTO public.auth_role_permissions (role_code, permission)
       VALUES ('custom.test_grader_only', 'course.grade'), ('custom.test_grader_only', 'course.access')
       ON CONFLICT DO NOTHING`
    );
    // 创建带 course.access 的学员角色
    await pool.query(
      `INSERT INTO public.auth_roles (code, name, kind, description, is_active)
       VALUES ('custom.test_course_viewer', '测试课程体验员', 'custom', '前台灰度', TRUE) ON CONFLICT (code) DO NOTHING`
    );
    await pool.query(
      `INSERT INTO public.auth_role_permissions (role_code, permission)
       VALUES ('custom.test_course_viewer', 'course.access') ON CONFLICT DO NOTHING`
    );

    const manager = await createUser('mgr_teacher', '存在老师', ['role.course_teacher']);
    const grader = await createUser('ta_grader', '助教小王', ['custom.test_grader_only']);
    const studentA = await createUser('stu_alpha', '学员甲', ['custom.test_course_viewer', 'custom.paid_member']);
    const studentB = await createUser('stu_beta', '学员乙', ['custom.test_course_viewer', 'custom.paid_member']);
    const nonMember = await createUser('stu_free', '非会员丙', ['custom.test_course_viewer']);

    // 通过服务建立课程、章节、课时与助教指派
    const createdCourse = await adminCourseService.createCourse(manager, {
      title: '《聪明的投资者》系列课',
      summary: '价值投资基础',
      accessLevel: 'paid_member',
      status: 'published',
    });
    const courseId = createdCourse.course.id;
    await adminCourseService.addStaff(manager, courseId, { username: grader.username, staffRole: 'grader', notifyOnSubmit: true });

    const ch = await adminCourseService.createChapter(manager, courseId, { title: '第一章 投资框架', status: 'published' });
    const ls = await adminCourseService.createLesson(manager, courseId, {
      chapterId: ch.chapter.id,
      title: '区分投资与投机',
      status: 'published',
      assignmentMode: 'required',
      assignmentPromptMd: '完成课中 4 道随堂题并提交复盘。',
    });
    const lessonId = ls.lesson.id;

    // 搭建真实 Express 应用（按请求头 x-test-actor 注入真实鉴权主体，走完整路由/multer/错误处理链）
    const actorMap = new Map([
      [manager.username, manager],
      [grader.username, grader],
      [studentA.username, studentA],
      [studentB.username, studentB],
      [nonMember.username, nonMember],
    ]);

    const app = express();
    app.use(express.json({ limit: '2mb' }));
    app.use(securityHeaders);
    app.use((req, res, next) => {
      const key = req.headers['x-test-actor'];
      if (key && actorMap.has(key)) {
        const actor = actorMap.get(key);
        req.session = {
          user: actor.username,
          subjectId: actor.subjectId,
          authVersion: actor.auth_version,
        };
      }
      next();
    });
    app.use('/api/admin/courses', adminCourseRoutes);
    app.use('/api/courses', courseRoutes);
    app.use(errorHandler);

    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    async function req(actor, method, urlPath, { body, headers = {} } = {}) {
      const hdrs = Object.assign({}, headers);
      if (actor) hdrs['x-test-actor'] = actor.username;
      let payload = body;
      if (body !== undefined && !Buffer.isBuffer(body) && typeof body !== 'string') {
        hdrs['content-type'] = 'application/json';
        payload = JSON.stringify(body);
      }
      const resp = await fetch(baseUrl + urlPath, { method, headers: hdrs, body: payload });
      const ct = String(resp.headers.get('content-type') || '');
      let data = null;
      if (resp.status !== 204 && resp.status !== 304) {
        data = ct.includes('application/json') ? await resp.json().catch(() => null) : Buffer.from(await resp.arrayBuffer());
      }
      return { status: resp.status, headers: resp.headers, data };
    }
    await check('AC-11: 毒性 Zip Slip / 非法扩展名 / 缺失 manifest 课程包一律 400 拒绝且磁盘零残留', async () => {
      const evilZip = buildZipBuffer({ '../evil.sh': 'rm -rf /', 'manifest.json': '{}' });
      const m1 = makeMultipartZip(evilZip, 'evil.zip');
      const r1 = await req(manager, 'POST', `/api/admin/courses/${courseId}/lessons/${lessonId}/media-pack`, {
        body: m1.body,
        headers: { 'content-type': m1.contentType },
      });
      assert.strictEqual(r1.status, 400);
      assert.strictEqual(r1.data.code, 'invalid_zip_entry');

      const htmlZip = buildZipBuffer({ 'assets/xss.html': '<script>alert(1)</script>', 'manifest.json': '{}' });
      const m2 = makeMultipartZip(htmlZip, 'xss.zip');
      const r2 = await req(manager, 'POST', `/api/admin/courses/${courseId}/lessons/${lessonId}/media-pack`, {
        body: m2.body,
        headers: { 'content-type': m2.contentType },
      });
      assert.strictEqual(r2.status, 400);
      assert.strictEqual(fs.readdirSync(mediaDir).length, 0, '失败上传不得残留任何解包目录');
    });

    await check('AC-14(前置): 纯助教与普通学员严禁上传课程包或校准时间轴（403）', async () => {
      const goodZip = makeValidCoursePackZip();
      const mp = makeMultipartZip(goodZip);
      const rGrader = await req(grader, 'POST', `/api/admin/courses/${courseId}/lessons/${lessonId}/media-pack`, {
        body: mp.body,
        headers: { 'content-type': mp.contentType },
      });
      assert.strictEqual(rGrader.status, 403);

      const rStu = await req(studentA, 'PUT', `/api/admin/courses/${courseId}/lessons/${lessonId}/timeline`, {
        body: { slides: [{ index: 1, startSec: 0 }] },
      });
      assert.strictEqual(rStu.status, 403);
    });

    await check('AC-12: 课程包上传原子落盘 + 受控媒体鉴权/ETag 304/X-Accel-Redirect 与越权 403 拦截', async () => {
      const goodZip = makeValidCoursePackZip();
      const mp = makeMultipartZip(goodZip, 'smart_investor_01.zip');
      const up = await req(manager, 'POST', `/api/admin/courses/${courseId}/lessons/${lessonId}/media-pack`, {
        body: mp.body,
        headers: { 'content-type': mp.contentType },
      });
      assert.strictEqual(up.status, 200);
      assert.strictEqual(up.data.deliveryMode, 'audio_ppt');
      assert.strictEqual(up.data.segmentCount, 2);
      assert.strictEqual(up.data.slideCount, 2);
      assert.strictEqual(up.data.exerciseCount, 2);

      // 付费学员读取 init / seg / slide / thumb / playlist / asset，并校验 CSP 放行 media-src blob:
      const segRes = await req(studentA, 'GET', `/api/courses/${courseId}/lessons/${lessonId}/media/seg/0`);
      assert.strictEqual(segRes.status, 200);
      assert.strictEqual(segRes.data.toString('utf8'), 'FAKE_SEG_DATA_00');
      assert.ok(String(segRes.headers.get('content-security-policy') || '').includes("media-src 'self' blob:"), 'CSP 应放行 media-src blob:');
      const etag = segRes.headers.get('etag');
      assert.ok(etag, '应下发私有 ETag');

      const seg304 = await req(studentA, 'GET', `/api/courses/${courseId}/lessons/${lessonId}/media/seg/0`, {
        headers: { 'if-none-match': etag },
      });
      assert.strictEqual(seg304.status, 304);

      const m3u8 = await req(studentA, 'GET', `/api/courses/${courseId}/lessons/${lessonId}/media/playlist.m3u8`);
      assert.strictEqual(m3u8.status, 200);
      assert.ok(m3u8.data.toString('utf8').includes(`/api/courses/${courseId}/lessons/${lessonId}/media/seg/0`));

      // 开启 X-Accel-Redirect 模式：有权限返回内部头，无权限绝不返回内部头
      process.env.USE_NGINX_ACCEL_COURSE_MEDIA = '1';
      try {
        const accelOk = await req(studentA, 'GET', `/api/courses/${courseId}/lessons/${lessonId}/media/slide/1`);
        assert.strictEqual(accelOk.status, 200);
        assert.ok(String(accelOk.headers.get('x-accel-redirect') || '').startsWith('/_internal_course_media/'));

        const denied = await req(nonMember, 'GET', `/api/courses/${courseId}/lessons/${lessonId}/media/slide/1`, {
          headers: { 'if-none-match': etag },
        });
        assert.strictEqual(denied.status, 403);
        assert.strictEqual(denied.headers.get('x-accel-redirect'), null);
      } finally {
        delete process.env.USE_NGINX_ACCEL_COURSE_MEDIA;
      }

      // 讲师校准时间轴成功
      const cal = await req(manager, 'PUT', `/api/admin/courses/${courseId}/lessons/${lessonId}/timeline`, {
        body: { slides: [{ index: 2, startSec: 11 }], exercises: [{ id: 'ex_2_dice', triggerSec: 13 }] },
      });
      assert.strictEqual(cal.status, 200);
      assert.strictEqual(cal.data.slides.find((s) => s.index === 2).startSec, 11);
    });

    await check('AC-13: 随堂盲盒卷服务端静默锁定防剧透（绝不泄露未分配卷，提交前不发解析）', async () => {
      const r1 = await req(studentA, 'GET', `/api/courses/${courseId}/lessons/${lessonId}/exercises`);
      assert.strictEqual(r1.status, 200);
      const dice1 = r1.data.items.find((x) => x.id === 'ex_2_dice');
      assert.ok(dice1 && dice1.assignedVariant && dice1.assignedVariant.key);
      assert.strictEqual(dice1.variants, undefined, '响应体绝不可包含多套盲盒 variants 数组');
      assert.strictEqual(dice1.assignedVariant.expected, null, '提交前严禁提前下发期望解析');

      // 重复刷新必须锁定同一套卷
      const r1Again = await req(studentA, 'GET', `/api/courses/${courseId}/lessons/${lessonId}/exercises`);
      assert.strictEqual(r1Again.data.items.find((x) => x.id === 'ex_2_dice').assignedVariant.key, dice1.assignedVariant.key);

      // 提交后才揭晓本卷解析
      const saveEx1 = await req(studentA, 'PUT', `/api/courses/${courseId}/lessons/${lessonId}/exercises/ex_1_inventory`, {
        body: { answer: { selected: ['买基金', '股票'], other: '个人借条' }, syncToHomeworkDraft: true },
      });
      assert.strictEqual(saveEx1.status, 200);
      assert.ok(saveEx1.data.syncedHomeworkId, '应自动同步写入本课时主作业草稿');

      const saveEx2 = await req(studentA, 'PUT', `/api/courses/${courseId}/lessons/${lessonId}/exercises/ex_2_dice`, {
        body: { answer: { choice: '玩', reason: '能重复博弈多次' }, syncToHomeworkDraft: true },
      });
      assert.strictEqual(saveEx2.status, 200);
      assert.ok(saveEx2.data.exercise.assignedVariant.expected, '提交后应下发本卷数学期望解析');
      assert.ok(saveEx2.data.compiledHomeworkMarkdown.includes('个人借条'));
      assert.ok(saveEx2.data.compiledHomeworkMarkdown.includes('能重复博弈多次'));
    });

    await check('AC-15: 课后提问带时间戳 + 讲师回复与精选 + 双向铃铛通知 + 隐藏脱敏', async () => {
      const ask = await req(studentA, 'POST', `/api/courses/${courseId}/lessons/${lessonId}/questions`, {
        body: { bodyText: '请问安全边际具体怎么打折？', anchorSec: 12, anchorSlideIndex: 2 },
      });
      assert.strictEqual(ask.status, 201);
      const qid = ask.data.id;

      // 老师与助教收到未读提问通知
      const mgrInbox = await notificationService.listInbox(manager.username, { limit: 10 }, manager.subjectId);
      const qNotice = mgrInbox.items.find((n) => n.target && n.target.kind === 'course_lesson_question' && String(n.target.questionId) === String(qid));
      assert.ok(qNotice, '讲师应收到课后提问站内通知');

      // 同课付费学员 B 可以看到 A 的提问，非会员被 403 拦截
      const listB = await req(studentB, 'GET', `/api/courses/${courseId}/lessons/${lessonId}/questions?filter=pending`);
      assert.strictEqual(listB.status, 200);
      assert.strictEqual(listB.data.items.length, 1);
      assert.strictEqual(listB.data.canAnswerAsTeacher, false);
      const listDenied = await req(nonMember, 'GET', `/api/courses/${courseId}/lessons/${lessonId}/questions`);
      assert.strictEqual(listDenied.status, 403);

      // 讲师回复并设为精选
      const rep = await req(manager, 'POST', `/api/courses/${courseId}/lessons/${lessonId}/questions/${qid}/replies`, {
        body: { bodyText: '把估算胜率打五折后仍正期望才出手。' },
      });
      assert.strictEqual(rep.status, 201);
      assert.strictEqual(rep.data.isTeacher, true);

      const pin = await req(manager, 'PATCH', `/api/admin/courses/${courseId}/lessons/${lessonId}/questions/${qid}`, {
        body: { isPinned: true },
      });
      assert.strictEqual(pin.status, 200);
      assert.strictEqual(pin.data.isPinned, true);

      // 学员 A 收到讲师回复通知
      const stuInbox = await notificationService.listInbox(studentA.username, { limit: 10 }, studentA.subjectId);
      const rNotice = stuInbox.items.find((n) => n.target && n.target.kind === 'course_lesson_question_reply' && String(n.target.questionId) === String(qid));
      assert.ok(rNotice, '提问学员应收到讲师回复站内通知');

      // 隐藏问答后，关联通知失效且标题脱敏为中性文案
      const hide = await req(manager, 'PATCH', `/api/admin/courses/${courseId}/lessons/${lessonId}/questions/${qid}`, {
        body: { status: 'hidden' },
      });
      assert.strictEqual(hide.status, 200);
      const stuInboxAfter = await notificationService.listInbox(studentA.username, { limit: 10 }, studentA.subjectId);
      const hiddenNotice = stuInboxAfter.items.find((n) => n.id === rNotice.id);
      assert.strictEqual(hiddenNotice.invalidated, true);
      assert.strictEqual(hiddenNotice.title, '课程问答动态已更新');
      assert.strictEqual(hiddenNotice.body, '');
      assert.strictEqual(hiddenNotice.target.kind, 'none');
    });

    await check('AC-16: 前端真实 client.js + CoursesApi + Presenter + courses-view + 真实 projectModal 接缝与零内联样式', async () => {
      const dom = new JSDOM('<!doctype html><html><body><div id="courses-page-body"></div></body></html>', {
        url: `${baseUrl}/?main=courses&course=${courseId}&lesson=${lessonId}`,
        runScripts: 'outside-only',
      });
      const win = dom.window;
      const errors = [];
      win.addEventListener('error', (e) => errors.push(e.error || e.message));
      win.username = studentA.username;
      win.api = (p) => p;
      win.showToast = (m) => { win.__lastToast = m; };
      win.escapeHtml = (s) => String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      win.fetch = (url, opts = {}) => {
        const hdrs = Object.assign({}, opts.headers || {}, { 'x-test-actor': studentA.username });
        return global.fetch(url.startsWith('http') ? url : (baseUrl + url), Object.assign({}, opts, { headers: hdrs }));
      };
      win.AbortController = global.AbortController;
      win.URLSearchParams = global.URLSearchParams;
      win.FormData = global.FormData;
      win.HTMLMediaElement.prototype.pause = () => {};
      win.HTMLMediaElement.prototype.play = () => Promise.resolve();
      win.CourseEditor = {
        renderMarkdown: (el, md) => { el.textContent = md || ''; },
        mount: async () => ({ getValue: () => '', destroy: () => {} }),
      };

      // 加载真实站内底座：dialog.js (projectModal) + client.js (siteApi) + courses-api/presenter/view
      ['shared/dialog.js', 'js/api/client.js', 'js/api/courses-api.js', 'js/presenters/courses-presenter.js', 'js/views/courses-view.js']
        .forEach((rel) => win.eval(fs.readFileSync(path.join(PUBLIC_DIR, rel), 'utf8')));

      await win.CoursesPresenter.enterFromUrl();
      const root = win.document.getElementById('courses-page-body');
      let exBtn = null;
      for (let i = 0; i < 40; i++) {
        exBtn = root.querySelector('[data-crs-act="open-inline-ex"][data-ex-id="ex_2_dice"]');
        if (exBtn) break;
        await new Promise((r) => setTimeout(r, 50));
      }

      assert.ok(root.querySelector('#crs-ap-wrap'), '应渲染音频+2K PPT 同步课播放器');
      assert.ok(root.querySelector('#crs-ap-range'), '应渲染原生 range 进度条');
      assert.strictEqual(root.querySelector('[data-tab="calibrate"]'), null, '普通学员绝不可见「校准时间轴」页签');
      const exTabBtn = root.querySelector('[data-tab="exercises"]');
      const hwTabBtn = root.querySelector('[data-tab="homework"]');
      assert.ok(exTabBtn && exTabBtn.textContent.includes('课中作业'), '应独立展示「课中作业」页签');
      assert.ok(hwTabBtn && hwTabBtn.textContent.includes('课后作业'), '应独立保留「课后作业」页签');

      // 切换到「课中作业」页签：展示弹点列表与一键同步至课后作业按钮
      exTabBtn.click();
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(root.querySelector('.crs-ex-summary-box'), '「课中作业」页签应展示课中随堂弹点列表');
      assert.ok(root.querySelector('[data-crs-act="sync-ex-to-hw"]'), '「课中作业」页签应提供一键同步到课后作业按钮');

      // 切换到「课后作业」页签：不应重复塞入整块课中作业卡片
      root.querySelector('[data-tab="homework"]').click();
      await new Promise((r) => setTimeout(r, 40));
      assert.strictEqual(root.querySelector('.crs-ex-summary-box'), null, '「课后作业」页签不得重复展示整块课中作业卡片');
      assert.strictEqual(root.querySelectorAll('[style]').length, 0, '必须严格遵守零内联 style 属性约束');
      assert.strictEqual(errors.length, 0, '前端运行零未捕获异常: ' + errors.join('; '));

      // 校验右侧悬浮「课中作业」抽屉入口（与左侧意见反馈镜像对称）
      const exFab = win.document.getElementById('crs-ex-fab');
      assert.ok(exFab && exFab.textContent.includes('课中作业'), '有课中作业时应挂载右侧悬浮竖排抽屉入口');

      // 点击随堂练习按钮，拉出右侧抽屉并挂载富文本编辑器（支持加粗/表格/粘贴截图）
      let mountedDraft = '';
      win.CourseEditor.mount = async (hostEl, opts) => {
        mountedDraft = (opts && opts.initialMarkdown) || '';
        const ta = win.document.createElement('textarea');
        ta.value = mountedDraft;
        hostEl.appendChild(ta);
        return {
          getValue: () => ta.value,
          setValue: (v) => { ta.value = v; },
          destroy: () => { hostEl.innerHTML = ''; },
        };
      };
      const exBtnNow = root.querySelector('[data-crs-act="open-inline-ex"][data-ex-id="ex_2_dice"]');
      assert.ok(exBtnNow, '播放器栏应展示随堂练习快捷按钮');
      exBtnNow.click();
      await new Promise((r) => setTimeout(r, 60));
      const drawer = win.document.getElementById('crs-ex-drawer');
      assert.ok(drawer && drawer.hidden === false, '点击课中作业应拉出右侧抽屉');
      assert.ok(drawer.querySelector('.crs-ex-editor-host'), '抽屉内应挂载富文本编辑器宿主');
      assert.strictEqual(drawer.querySelectorAll('[style]').length, 0, '右侧抽屉同样必须零内联 style 属性');
      const bodyText = drawer.textContent || '';
      assert.ok(!bodyText.includes('[object '), '抽屉渲染不得出现 [object ...] 非法文本');
      assert.ok(bodyText.includes('掷骰子游戏'), '右侧抽屉应渲染随堂题标题');

      // 输入未保存草稿后收起抽屉再重新展开，草稿必须完整保留
      const drawerTa = drawer.querySelector('.crs-ex-editor-host textarea');
      assert.ok(drawerTa, '富文本编辑器容器应成功挂载');
      drawerTa.value = '**未保存的表格分析草稿**';
      drawer.querySelector('[data-crs-drawer-act="collapse"]').click();
      assert.strictEqual(drawer.hidden, true, '点击「收起 ▸」应立即收起抽屉且不遮挡 PPT');
      exFab.click();
      await new Promise((r) => setTimeout(r, 60));
      assert.strictEqual(drawer.hidden, false, '点击右侧悬浮入口应重新拉出抽屉');
      assert.strictEqual(drawer.querySelector('.crs-ex-editor-host textarea').value, '**未保存的表格分析草稿**', '收起再打开应保留未保存富文本草稿');

      // 验证通用 single_choice + securityLinks（直达本站证券分析页）过滤非法代码与安全投影
      const rulesMod = require('../domain/courseRules');
      const scProj = rulesMod.projectExerciseForStudent({
        id: 'pe_ex_1_oil',
        type: 'single_choice',
        title: '练习一：三桶油选哪家',
        choices: ['中国海油', '中国石油', '中国石化'],
        securityLinks: [
          { code: '600938.SH', label: '中国海油' },
          { code: 'javascript:alert(1)', label: '恶意链接' },
        ],
      }, '', null);
      assert.strictEqual(scProj.securityLinks.length, 1, '非法证券代码应被过滤，仅保留合法代码');
      assert.strictEqual(scProj.securityLinks[0].code, '600938.SH');
      const siteProj = rulesMod.projectExerciseForStudent({
        id: 'pe_ex_2_house_bond',
        type: 'short_answer',
        title: '练习二：十年期国债 vs 房子收益率',
        liveMetrics: ['cn10y_bond_yield', 'bogus_metric'],
        siteLinks: [
          { page: 'market-volatility', label: '市场周期与10年期国债收益率' },
          { page: 'https://evil.example', label: '非法外链' },
        ],
      }, '', null);
      assert.deepStrictEqual(siteProj.liveMetrics, ['cn10y_bond_yield'], '仅允许白名单实时指标键');
      assert.strictEqual(siteProj.siteLinks.length, 1, '仅允许白名单站内页面链接');
      assert.strictEqual(siteProj.siteLinks[0].page, 'market-volatility');
      const scMd = rulesMod.formatInlineExercisesToHomeworkMarkdown(
        [{ id: 'pe_ex_1_oil', type: 'single_choice', title: '三桶油选哪家' }],
        new Map([['pe_ex_1_oil', { submitted_at: new Date().toISOString(), answer_json: { choice: '中国海油', reason: '市盈率最低' } }]])
      );
      assert.ok(scMd.includes('中国海油') && scMd.includes('市盈率最低'), '单选+理由应正确汇总到作业草稿');
      assertSettledUI({ window: win, document: win.document, errors }, {});
    });

    const realLesson1PackPath = 'd:\\Users\\shipin\\output\\course_packs\\区分投资与投机_course_pack.zip';
    if (fs.existsSync(realLesson1PackPath)) {
      await check('AC-17(实包验真): 第一期《区分投资与投机》30MB 真实课程包经 HTTP 接口原子解包与盲盒下发', async () => {
        const lsReal = await adminCourseService.createLesson(manager, courseId, {
          chapterId: ch.chapter.id,
          title: '第一期：区分投资与投机（实包）',
          status: 'published',
          assignmentMode: 'required',
        });
        const realLessonId = lsReal.lesson.id;
        const realBuf = fs.readFileSync(realLesson1PackPath);
        const mp = makeMultipartZip(realBuf, 'lesson1_real.zip');
        const up = await req(manager, 'POST', `/api/admin/courses/${courseId}/lessons/${realLessonId}/media-pack`, {
          body: mp.body,
          headers: { 'content-type': mp.contentType },
        });
        assert.strictEqual(up.status, 200, '真实课程包上传应成功: ' + JSON.stringify(up.data));
        assert.strictEqual(up.data.slideCount, 20, '第一期实包应含 20 页 2K PPT');
        assert.strictEqual(up.data.segmentCount, 298, '第一期实包应含 298 个 10s 音频分片');
        assert.strictEqual(up.data.exerciseCount, 4, '第一期实包应含 4 道随堂题');

        const detail = await req(studentA, 'GET', `/api/courses/${courseId}/lessons/${realLessonId}`);
        assert.strictEqual(detail.status, 200);
        assert.strictEqual(detail.data.lesson.deliveryMode, 'audio_ppt');
        assert.ok(detail.data.lesson.lectureMarkdown.includes(`/api/courses/${courseId}/lessons/${realLessonId}/media/asset/`), '精校讲义内嵌图表应已重写为受控媒体资产路由');

        const slide1 = await req(studentA, 'GET', `/api/courses/${courseId}/lessons/${realLessonId}/media/slide/1`);
        assert.strictEqual(slide1.status, 200);
        assert.ok(slide1.data.length > 50000, '2K 无损 WebP 幻灯片字节数应正常');

        const exList = await req(studentA, 'GET', `/api/courses/${courseId}/lessons/${realLessonId}/exercises`);
        assert.strictEqual(exList.status, 200);
        assert.strictEqual(exList.data.items.length, 4);
        const dice = exList.data.items.find((x) => x.type === 'dice_game');
        assert.ok(dice && dice.assignedVariant && ['A', 'B', 'C'].includes(dice.assignedVariant.key));
        assert.strictEqual(dice.variants, undefined, '实包盲盒卷同样严禁泄露未分配卷');
        assert.deepStrictEqual(dice.choices, ['玩', '不玩'], '实包掷骰子题应仅含「玩 / 不玩」两个无剧透选项');
      });
    }
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (pool) await pool.end().catch(() => {});
    await adminClient.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [tempDbName]).catch(() => {});
    await adminClient.query(`DROP DATABASE IF EXISTS "${tempDbName}"`).catch(() => {});
    await adminClient.end().catch(() => {});
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n音频+PPT 同步课与课后问答跨层回归完成：${results.length - failed.length} 通过 / ${failed.length} 失败`);
  if (failed.length) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

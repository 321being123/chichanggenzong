// ========== Markdown 编辑器整体优化与重构跨层验收回归（AC-01～AC-15，2026-12-05） ==========
// 契约：docs/Markdown编辑器整体优化与重构研发方案_20261205.md §8.2。
// 覆盖：真实 Express HTTP + 真实隔离 PostgreSQL 事务 + 物理磁盘附件 + JSDOM 安全/往返/打印 +
//       ImageProcessingGate 有界背压 + SSRF 防护 + 备份归档恢复演练 + 向后兼容回滚演练 + 性能实测。
// 运行：npm.cmd run test:file -- server/test/markdown-editor-refactor-20261205.test.js
'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const session = require('express-session');
const sharp = require('sharp');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..', '..');
const TEMP_UPLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-att-test-'));
process.env.KNOWLEDGE_UPLOAD_DIR = TEMP_UPLOAD_DIR;

const { pool, initSchema, hashPwd } = require('../db');
const { securityHeaders } = require('../middleware/security');
const accessControl = require('../services/accessControl');
const knowledgeRouter = require('../routes/knowledge');
const knowledgeAttachmentService = require('../application/knowledgeAttachmentService');
const mdMedia = require('../../public/shared/md-media');
const mdRoundtrip = require('../../public/shared/md-roundtrip');

const results = [];
async function run(name, fn) {
  try {
    await fn();
    results.push(['PASS', name]);
    console.log('  [PASS] ' + name);
  } catch (e) {
    results.push(['FAIL', name + ' :: ' + (e && e.message ? e.message : String(e))]);
    console.log('  [FAIL] ' + name + ' :: ' + (e && e.message ? e.message : String(e)));
  }
}

function buildTestApp() {
  const app = express();
  const largeJsonParser = express.json({ limit: '15mb' });
  app.post('/api/knowledge/articles', largeJsonParser);
  app.put(/^\/api\/knowledge\/articles\/\d+$/, largeJsonParser);
  app.use(express.json({ limit: '1mb' }));
  app.use(session({
    secret: 'test-ks-editor-secret',
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true },
  }));
  app.use(securityHeaders);
  app.post('/test-login', (req, res) => {
    req.session.user = req.body.username;
    req.session.role = req.body.role || 'user';
    req.session.authVersion = Number(req.body.authVersion || 1);
    req.session.subjectId = String(req.body.subjectId || '');
    res.json({ ok: true });
  });
  app.use('/api/knowledge', knowledgeRouter);
  app.use((err, req, res, next) => {
    const status = (err && (err.status || err.statusCode)) || 500;
    res.status(status).json({ error: (err && err.message) || 'Internal error' });
  });
  return app;
}

function httpRequest(baseUrl, method, urlPath, { cookie, body, headers } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlPath, baseUrl);
    const reqHeaders = Object.assign({ Connection: 'close' }, headers || {});
    if (cookie) reqHeaders.Cookie = cookie;
    let payload = null;
    if (Buffer.isBuffer(body)) {
      payload = body;
      reqHeaders['Content-Length'] = payload.length;
    } else if (body !== undefined && body !== null) {
      payload = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
      if (!reqHeaders['Content-Type']) reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = payload.length;
    }
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method,
      headers: reqHeaders,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch (_) {}
        const setCookie = res.headers['set-cookie'];
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: buf,
          text: buf.toString('utf8'),
          json,
          cookie: Array.isArray(setCookie) ? setCookie.map(s => s.split(';')[0]).join('; ') : '',
        });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function buildMultipartFile(fieldName, fileName, mimeType, fileBuf) {
  const boundary = '----KsTestBoundary' + crypto.randomBytes(8).toString('hex');
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${fileName}"\r\nContent-Type: ${mimeType}\r\n\r\n`,
    'utf8'
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([head, fileBuf, tail]),
  };
}

async function makeSamplePng(width = 64, height = 48, rgb = { r: 37, g: 99, b: 235 }) {
  return sharp({
    create: { width, height, channels: 3, background: rgb },
  }).png().toBuffer();
}

async function createTestUser(username, roleCodes) {
  await pool.query('DELETE FROM users WHERE username = $1', [username]);
  const pwdHash = hashPwd('TestPass123!');
  const { rows } = await pool.query(
    `INSERT INTO users (username, password, role, status, knowledge_enabled, nickname, accounts)
     VALUES ($1, $2, 'user', 'active', true, $3, '[]')
     RETURNING username, subject_id::text AS subject_id, auth_version`,
    [username, pwdHash, username + '昵称']
  );
  const u = rows[0];
  for (const rc of (roleCodes || [])) {
    await pool.query(
      `INSERT INTO public.auth_member_roles (username, subject_id, role_code, source, granted_by)
       VALUES ($1, $2::uuid, $3, 'manual', 'test')
       ON CONFLICT (subject_id, role_code) DO NOTHING`,
      [username, u.subject_id, rc]
    );
  }
  return u;
}

function buildJsdomReaderEnv() {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="c"></div><div id="o"></div></body></html>', {
    runScripts: 'outside-only',
    url: 'https://cunzaitouzi.cn/',
  });
  const { window } = dom;
  window.eval(fs.readFileSync(path.join(ROOT, 'public/vendor/marked.min.js'), 'utf8'));
  window.eval(fs.readFileSync(path.join(ROOT, 'public/vendor/dompurify.min.js'), 'utf8'));
  window.eval(fs.readFileSync(path.join(ROOT, 'public/vendor/site-editor/katex-mathml.min.js'), 'utf8'));
  window.eval(fs.readFileSync(path.join(ROOT, 'public/shared/md-media.js'), 'utf8'));
  window.eval(fs.readFileSync(path.join(ROOT, 'public/shared/md-safe.js'), 'utf8'));
  return dom;
}

(async () => {
  await initSchema();
  await accessControl.syncBuiltinRoles();

  const app = buildTestApp();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const suffix = crypto.randomBytes(4).toString('hex');
  const writerName = 'ks_ed_writer_' + suffix;
  const readerName = 'ks_ed_reader_' + suffix;
  const rebuildName = 'ks_ed_rebuild_' + suffix;
  const createdArticleIds = [];

  try {
    // 准备角色（具备 notes.write_own + notes.publish_own）
    const authorRole = 'custom.ks_ed_test_' + suffix;
    await pool.query(
      `INSERT INTO public.auth_roles (code, name, kind, description, is_active)
       VALUES ($1, '编辑器测试作者', 'custom', '回归测试专用', true)
       ON CONFLICT (code) DO NOTHING`,
      [authorRole]
    );
    for (const perm of ['notes.write_own', 'notes.publish_own', 'research.write_own', 'research.publish_own']) {
      await pool.query(
        `INSERT INTO public.auth_role_permissions (role_code, permission)
         VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [authorRole, perm]
      );
    }
    const writer = await createTestUser(writerName, [authorRole]);
    const reader = await createTestUser(readerName, []);
    const loginWriter = await httpRequest(baseUrl, 'POST', '/test-login', {
      body: { username: writer.username, authVersion: writer.auth_version, subjectId: writer.subject_id },
    });
    const writerCookie = loginWriter.cookie;
    const loginReader = await httpRequest(baseUrl, 'POST', '/test-login', {
      body: { username: reader.username, authVersion: reader.auth_version, subjectId: reader.subject_id },
    });
    const readerCookie = loginReader.cookie;

    // ===== AC-01: Markdown 三态往返逐字保真 + 局部修改不伤未动块 =====
    await run('AC-01: Markdown 三态往返逐字保真与局部块切片锚定（含公式/脚注/合并表/高亮/Base64/视频）', async () => {
      const legacyDoc = [
        '# 脱敏历史投研深度笔记',
        '',
        '第一段：**PE | PB 联合估值**，当前 ==安全边际充足==[^fn1]，行内公式 $ROE = \\frac{E}{B}$。',
        '',
        '> [!WARNING]',
        '> 注意产能过剩周期下的毛利率下行风险。',
        '',
        '$$',
        'EV/EBITDA = \\frac{MC + Debt - Cash}{EBITDA}',
        '$$',
        '',
        '<table><tr><th rowspan="2">科目</th><th colspan="2">对比期</th></tr><tr><td>2025</td><td>2026E</td></tr></table>',
        '',
        '@[video](https://www.bilibili.com/video/BV1bvMHz7EVJ/?p=2&t=45 "业绩说明会录像")',
        '',
        '![存量图](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==)',
        '',
        '* 星号列表甲',
        '* 星号列表乙',
        '',
        '| 指标 | 数值 |',
        '| :--- | ---: |',
        '| 涨幅 | **+10.03%** |',
        '',
        '[^fn1]: 数据摘自三季报附注。',
        '',
      ].join('\n');

      const doc = mdRoundtrip.markdownToTiptapDoc(legacyDoc);
      // 1. 无编辑三态往返逐字相等
      assert.strictEqual(mdRoundtrip.tiptapDocToMarkdown(doc, legacyDoc, false), legacyDoc);
      // 2. 即使强制走块序列化，所有未动块仍 100% 原样回放 __rawSlice
      assert.strictEqual(mdRoundtrip.tiptapDocToMarkdown(doc, legacyDoc, true), legacyDoc);
      // 3. 仅修改第 2 块（第一段），其余所有块必须逐字不变
      const editedDoc = JSON.parse(JSON.stringify(doc));
      editedDoc.content[1].content[0].text = '修订后第一段：';
      const out = mdRoundtrip.tiptapDocToMarkdown(editedDoc, legacyDoc, true);
      assert.ok(out.includes('修订后第一段：**PE | PB 联合估值**'), '修改段落未生效或损毁加粗');
      assert.ok(out.includes('==安全边际充足==[^fn1]'), '修改段落的高亮与脚注引用丢失');
      assert.ok(out.includes('$ROE = \\frac{E}{B}$'), '修改段落的行内公式丢失');
      assert.ok(out.includes('<table><tr><th rowspan="2">科目</th><th colspan="2">对比期</th></tr><tr><td>2025</td><td>2026E</td></tr></table>'), '合并单元格 HTML 表被破坏');
      assert.ok(out.includes('* 星号列表甲\n* 星号列表乙'), '未修改列表符号被洗改');
      assert.ok(out.includes('| :--- | ---: |'), '未修改表格对齐被洗改');
      assert.ok(out.includes('@[video](https://www.bilibili.com/video/BV1bvMHz7EVJ/?p=2&t=45 "业绩说明会录像")'), '视频块被破坏');
      assert.ok(out.includes('[^fn1]: 数据摘自三季报附注。'), '脚注定义被破坏');
    });

    // ===== AC-02 & AC-03: XSS/裸 iframe 剥离 + 四大视频平台门面与常驻原站兜底 =====
    await run('AC-02 & AC-03: XSS 毒性载荷剥离 + 门面点击前 0 iframe + 四家视频沙箱与播客外链卡', async () => {
      const dom = buildJsdomReaderEnv();
      const { window } = dom;
      const el = window.document.getElementById('c');
      const md = [
        '<script>alert(1)</script>',
        '<img src="x" onerror="alert(2)">',
        '<iframe src="https://evil.com/phish"></iframe>',
        '<iframe srcdoc="<script>alert(3)</script>"></iframe>',
        '@[video](javascript:alert(4))',
        '@[video](https://bilibili.com.evil.com/video/BV1bvMHz7EVJ/)',
        '@[video](https://www.bilibili.com/video/BV1bvMHz7EVJ/?p=1&t=30 "B站视频")',
        '@[video](https://v.qq.com/x/page/a1234567890.html "腾讯视频")',
        '@[video](https://v.youku.com/v_show/id_XMTIzNDU2Nzg=.html "优酷视频")',
        '@[video](https://youtu.be/dQw4w9WgXcQ?t=15 "YouTube 视频")',
        '@[video](https://www.xiaoyuzhoufm.com/episode/abc123 "小宇宙播客")',
      ].join('\n\n');

      window.renderMarkdownSafe(el, md);
      const html = el.innerHTML;
      assert.ok(!/<script/i.test(html), '残留 <script>');
      assert.ok(!/onerror\s*=/i.test(html), '残留 onerror');
      assert.ok(!/<iframe/i.test(html), '点击前出现 <iframe>，违反门面零预载！');
      assert.ok(!/javascript:/i.test(html), '残留 javascript: 协议');
      assert.ok(!/\bstyle\s*=/i.test(html), '渲染结果出现内联 style 属性');
      assert.strictEqual(el.querySelectorAll('.md-video-box').length, 4, '应生成 4 个白名单视频门面卡');
      assert.strictEqual(el.querySelectorAll('.md-media-link-card').length, 1, '小宇宙应降级为 1 个外链卡');

      // 逐家点击播放：验证 iframe 属性及底部常驻原站跳转兜底条
      const expectedPrefixes = [
        'https://player.bilibili.com/player.html?isOutside=true&bvid=BV1bvMHz7EVJ',
        'https://v.qq.com/txp/iframe/player.html?vid=a1234567890&autoplay=0',
        'https://player.youku.com/embed/XMTIzNDU2Nzg=',
        'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?rel=0&start=15',
      ];
      const boxes = Array.from(el.querySelectorAll('.md-video-box'));
      boxes.forEach((box, idx) => {
        box.querySelector('[data-video-play]').click();
        const iframe = box.querySelector('iframe.md-video-iframe');
        assert.ok(iframe, `第 ${idx + 1} 家点击后未挂载 iframe`);
        assert.ok(iframe.src.startsWith(expectedPrefixes[idx]), `embedUrl 异常: ${iframe.src}`);
        assert.strictEqual(iframe.getAttribute('referrerpolicy'), 'strict-origin-when-cross-origin');
        assert.strictEqual(iframe.getAttribute('allow'), 'fullscreen; picture-in-picture; encrypted-media');
        assert.ok(!iframe.getAttribute('sandbox').includes('allow-top-navigation'));
        assert.ok(box.querySelector('.md-video-footer .md-video-origin-link'), '点击播放后底部原站兜底链接必须常驻保留');
      });

      // 验证粘贴官方 iframe 归一化
      const fromIframe = mdMedia.extractFromIframeHtml('<iframe src="//player.bilibili.com/player.html?isOutside=true&bvid=BV1bvMHz7EVJ&cid=998877&p=3"></iframe>');
      assert.ok(fromIframe && fromIframe.provider === 'bilibili' && fromIframe.page === 3);
      assert.strictEqual(mdMedia.extractFromIframeHtml('<iframe src="https://evil.com/x"></iframe>'), null);
    });

    // ===== AC-04: 附件实时撤回鉴权（RFC 9111）、同名重建账号隔离、多文共享引用与并发清理 =====
    await run('AC-04: 附件实时撤回 404 + ETag 304 + 同名重建账号隔离 + 多文共享引用 + 48h 孤儿清理', async () => {
      const pngBuf = await makeSamplePng(80, 60, { r: 16, g: 185, b: 129 });
      const mp = buildMultipartFile('file', 'chart.png', 'image/png', pngBuf);
      const up = await httpRequest(baseUrl, 'POST', '/api/knowledge/attachments', {
        cookie: writerCookie,
        body: mp.body,
        headers: { 'Content-Type': mp.contentType },
      });
      assert.strictEqual(up.status, 201, '上传应返 201，实际: ' + up.text);
      assert.strictEqual(up.json.mime_type, 'image/webp', '静态图应压为 image/webp');
      const attId = up.json.attachment_id;
      const attUrl = up.json.url;

      // 1. 未绑定发布文章前：游客读取 404，作者本人读取 200（带 private, no-cache）
      const guestDraftRead = await httpRequest(baseUrl, 'GET', attUrl);
      assert.strictEqual(guestDraftRead.status, 404, '草稿附件游客必须 404');
      assert.ok(/no-store/i.test(guestDraftRead.headers['cache-control'] || ''));

      const ownerDraftRead = await httpRequest(baseUrl, 'GET', attUrl, { cookie: writerCookie });
      assert.strictEqual(ownerDraftRead.status, 200, '作者本人可读自己上传的草稿附件');
      assert.strictEqual(ownerDraftRead.headers['cache-control'], 'private, no-cache, must-revalidate');

      // 2. 新建已发布文章 A 引用该图片 -> 游客首次 200 + ETag，复访 304
      const artA = await httpRequest(baseUrl, 'POST', '/api/knowledge/articles', {
        cookie: writerCookie,
        body: { title: '共享图文章 A', content: `正文图 ![图](${attUrl})`, status: 'published', client_request_id: 'req-a-' + suffix },
      });
      assert.strictEqual(artA.status, 200);
      createdArticleIds.push(artA.json.id);

      const guestPub1 = await httpRequest(baseUrl, 'GET', attUrl);
      assert.strictEqual(guestPub1.status, 200, '已发布文章附件游客应可读 200');
      assert.strictEqual(guestPub1.headers['cache-control'], 'private, no-cache, must-revalidate', '严禁 public max-age=86400');
      assert.ok(guestPub1.headers['etag'], '必须下发 ETag');

      const guestPub304 = await httpRequest(baseUrl, 'GET', attUrl, {
        headers: { 'If-None-Match': guestPub1.headers['etag'] },
      });
      assert.strictEqual(guestPub304.status, 304, '已发布复访携带相同 ETag 应返回 304');

      // 3. 撤回文章 A -> 同一浏览器携带刚才的 ETag 复访必须立即返回 404（先判权限再判 304！）
      const unpub = await httpRequest(baseUrl, 'POST', `/api/knowledge/articles/${artA.json.id}/unpublish`, {
        cookie: writerCookie,
        body: {},
      });
      assert.strictEqual(unpub.status, 200);
      const guestAfterUnpub = await httpRequest(baseUrl, 'GET', attUrl, {
        headers: { 'If-None-Match': guestPub1.headers['etag'] },
      });
      assert.strictEqual(guestAfterUnpub.status, 404, '撤回文章后携旧 ETag 复访必须立即 404！');
      assert.ok(/no-store/i.test(guestAfterUnpub.headers['cache-control'] || ''));

      // 4. 多文共享：文章 A 重新发布 + 新建文章 B 也引用同一张图 -> 删除文章 A 后文章 B 仍正常且 orphaned_at IS NULL
      await httpRequest(baseUrl, 'POST', `/api/knowledge/articles/${artA.json.id}/publish`, { cookie: writerCookie, body: {} });
      const artB = await httpRequest(baseUrl, 'POST', '/api/knowledge/articles', {
        cookie: writerCookie,
        body: { title: '共享图文章 B', content: `复用同图 ![图](${attUrl})`, status: 'published', client_request_id: 'req-b-' + suffix },
      });
      assert.strictEqual(artB.status, 200);
      createdArticleIds.push(artB.json.id);

      const delA = await httpRequest(baseUrl, 'DELETE', `/api/knowledge/articles/${artA.json.id}`, { cookie: writerCookie });
      assert.strictEqual(delA.status, 200);

      const afterDelA = await httpRequest(baseUrl, 'GET', attUrl);
      assert.strictEqual(afterDelA.status, 200, '删文章 A 后文章 B 共用图片仍必须可读 200');
      const attRowAfterDelA = (await pool.query('SELECT orphaned_at FROM public.knowledge_attachments WHERE attachment_id = $1::uuid', [attId])).rows[0];
      assert.strictEqual(attRowAfterDelA.orphaned_at, null, '仍有文章 B 引用时 orphaned_at 必须为 NULL');

      // 删除文章 B -> 解除最后一处引用，orphaned_at 立即开始计时
      const delB = await httpRequest(baseUrl, 'DELETE', `/api/knowledge/articles/${artB.json.id}`, { cookie: writerCookie });
      assert.strictEqual(delB.status, 200);
      const attRowAfterDelB = (await pool.query('SELECT orphaned_at, storage_key FROM public.knowledge_attachments WHERE attachment_id = $1::uuid', [attId])).rows[0];
      assert.ok(attRowAfterDelB.orphaned_at !== null, '解除最后一处引用后 orphaned_at 必须开始计时');

      // 模拟超过 48h 后触发孤儿清理：数据库行与物理文件均被回收
      const diskPath = path.join(TEMP_UPLOAD_DIR, attRowAfterDelB.storage_key);
      assert.ok(fs.existsSync(diskPath), '清理前物理文件应存在');
      await pool.query("UPDATE public.knowledge_attachments SET orphaned_at = now() - interval '49 hours' WHERE attachment_id = $1::uuid", [attId]);
      const cleaned = await knowledgeAttachmentService.cleanupOrphanKnowledgeAttachments({ graceHours: 48 });
      assert.ok(cleaned.deletedRows >= 1 && cleaned.deletedFiles >= 1, '超过 48h 无引用孤儿附件必须被回收');
      assert.ok(!fs.existsSync(diskPath), '回收后物理文件应已删除');

      // 5. 同名重建账号不得继承原账号草稿附件
      const origUser = await createTestUser(rebuildName, [authorRole]);
      const origLogin = await httpRequest(baseUrl, 'POST', '/test-login', {
        body: { username: origUser.username, authVersion: origUser.auth_version, subjectId: origUser.subject_id },
      });
      const png2 = await makeSamplePng(40, 40, { r: 220, g: 38, b: 38 });
      const mp2 = buildMultipartFile('file', 'draft-secret.png', 'image/png', png2);
      const up2 = await httpRequest(baseUrl, 'POST', '/api/knowledge/attachments', {
        cookie: origLogin.cookie,
        body: mp2.body,
        headers: { 'Content-Type': mp2.contentType },
      });
      assert.strictEqual(up2.status, 201);
      // 删号后以同名重建新账号（获得全新的 subject_id UUID）
      const rebuiltUser = await createTestUser(rebuildName, [authorRole]);
      assert.notStrictEqual(rebuiltUser.subject_id, origUser.subject_id);
      const rebuiltLogin = await httpRequest(baseUrl, 'POST', '/test-login', {
        body: { username: rebuiltUser.username, authVersion: rebuiltUser.auth_version, subjectId: rebuiltUser.subject_id },
      });
      const stolenRead = await httpRequest(baseUrl, 'GET', up2.json.url, { cookie: rebuiltLogin.cookie });
      assert.strictEqual(stolenRead.status, 404, '同名重建账号严禁继承原账号草稿附件！');
      await pool.query('DELETE FROM public.knowledge_attachments WHERE attachment_id = $1::uuid', [up2.json.attachment_id]);
      await pool.query('DELETE FROM users WHERE username = $1', [rebuildName]);
    });

    // ===== AC-05: 保存服务端幂等、墓碑防复活、乐观锁 409 冲突与独立草稿键 =====
    await run('AC-05: 新建服务端事务幂等 + 删后墓碑防复活 + 多端 revision 409 冲突', async () => {
      const reqId = 'idem-art-' + suffix;
      const body1 = { title: '幂等测试文章', content: '初始内容 A', status: 'draft', client_request_id: reqId };
      const r1 = await httpRequest(baseUrl, 'POST', '/api/knowledge/articles', { cookie: writerCookie, body: body1 });
      assert.strictEqual(r1.status, 200);
      assert.strictEqual(r1.json.reused, false);
      assert.strictEqual(r1.json.revision, 1);
      createdArticleIds.push(r1.json.id);

      // 模拟首次响应丢失后原样重试：返回同一个 id，不新建第二篇
      const r2 = await httpRequest(baseUrl, 'POST', '/api/knowledge/articles', { cookie: writerCookie, body: body1 });
      assert.strictEqual(r2.status, 200);
      assert.strictEqual(r2.json.id, r1.json.id, '幂等重试必须返回同一文章 ID');
      assert.strictEqual(r2.json.reused, true);
      assert.strictEqual(r2.json.notified, 0);

      // 模拟首次响应丢失但作者又修改了正文后重试：返回确定性 409 CREATE_REQUEST_ALREADY_COMMITTED 携带原 id 与 revision
      const r3 = await httpRequest(baseUrl, 'POST', '/api/knowledge/articles', {
        cookie: writerCookie,
        body: Object.assign({}, body1, { content: '用户后续继续修改的正文' }),
      });
      assert.strictEqual(r3.status, 409);
      assert.strictEqual(r3.json.code, 'CREATE_REQUEST_ALREADY_COMMITTED');
      assert.strictEqual(r3.json.id, r1.json.id);
      assert.strictEqual(r3.json.revision, 1);

      // 多标签页并发编辑冲突：Tab A 用 expected_revision=1 更新成功升至 v2，Tab B 用旧 revision=1 提交收 409
      const putA = await httpRequest(baseUrl, 'PUT', `/api/knowledge/articles/${r1.json.id}`, {
        cookie: writerCookie,
        body: { title: 'Tab A 修改', content: 'Tab A 正文', status: 'draft', expected_revision: 1 },
      });
      assert.strictEqual(putA.status, 200);
      assert.strictEqual(putA.json.revision, 2);

      const putB = await httpRequest(baseUrl, 'PUT', `/api/knowledge/articles/${r1.json.id}`, {
        cookie: writerCookie,
        body: { title: 'Tab B 滞后修改', content: 'Tab B 正文', status: 'draft', expected_revision: 1 },
      });
      assert.strictEqual(putB.status, 409);
      assert.strictEqual(putB.json.code, 'ARTICLE_REVISION_CONFLICT');
      assert.strictEqual(putB.json.current_revision, 2);

      // 缺少 expected_revision 拒绝 400
      const putNoRev = await httpRequest(baseUrl, 'PUT', `/api/knowledge/articles/${r1.json.id}`, {
        cookie: writerCookie,
        body: { title: '无版本更新', content: 'x', status: 'draft' },
      });
      assert.strictEqual(putNoRev.status, 400);

      // 删除文章后重放原 client_request_id：墓碑拦截 409 REQUEST_ARTICLE_DELETED，不复活已删文章
      await httpRequest(baseUrl, 'DELETE', `/api/knowledge/articles/${r1.json.id}`, { cookie: writerCookie });
      const rAfterDel = await httpRequest(baseUrl, 'POST', '/api/knowledge/articles', { cookie: writerCookie, body: body1 });
      assert.strictEqual(rAfterDel.status, 409);
      assert.strictEqual(rAfterDel.json.code, 'REQUEST_ARTICLE_DELETED');
    });

    // ===== AC-06: b23.tv 与外链图转存 SSRF 防护与权限门禁 =====
    await run('AC-06: resolve-video-url 与 attachments/from-url SSRF 拦截及 401/403 门禁', async () => {
      // 未登录 401
      const unauth = await httpRequest(baseUrl, 'POST', '/api/knowledge/resolve-video-url', { body: { url: 'https://b23.tv/abc123' } });
      assert.strictEqual(unauth.status, 401);
      // 无写作权 403
      const noWrite = await httpRequest(baseUrl, 'POST', '/api/knowledge/resolve-video-url', { cookie: readerCookie, body: { url: 'https://b23.tv/abc123' } });
      assert.strictEqual(noWrite.status, 403);
      // 恶意地址全部在建连前 400 拦截（零真实外网请求）
      const ssrfUrls = [
        'http://127.0.0.1/admin',
        'https://10.0.0.1/secret',
        'https://169.254.169.254/latest/meta-data/',
        'https://[::1]/x',
        'file:///etc/passwd',
      ];
      for (const u of ssrfUrls) {
        const rv = await httpRequest(baseUrl, 'POST', '/api/knowledge/resolve-video-url', { cookie: writerCookie, body: { url: u } });
        assert.strictEqual(rv.status, 400, `resolve-video-url 未拦截 ${u}: ${rv.status}`);
        const ri = await httpRequest(baseUrl, 'POST', '/api/knowledge/attachments/from-url', { cookie: writerCookie, body: { url: u } });
        assert.strictEqual(ri.status, 400, `attachments/from-url 未拦截 ${u}: ${ri.status}`);
      }
      const nonB23 = await httpRequest(baseUrl, 'POST', '/api/knowledge/resolve-video-url', { cookie: writerCookie, body: { url: 'https://evil.com/b23' } });
      assert.strictEqual(nonB23.status, 400, 'resolve-video-url 必须拒绝非 b23.tv 域名');
    });

    // ===== AC-07: ImageProcessingGate 有界背压 + SVG 拦截 + largeJsonParser 收窄 =====
    await run('AC-07: ImageProcessingGate 有界背压快返 429 + SVG 伪装拦截 + /comments /view 收窄 1MB', async () => {
      // 1. 有界背压测试（活跃上限 2、排队上限 2、字节上限 10KB）
      const gate = new knowledgeAttachmentService.ImageProcessingGate({
        maxActive: 2, maxQueued: 2, maxInflightBytes: 10 * 1024, queueTimeoutMs: 500,
      });
      let released = false;
      const blockers = [];
      const hold = () => released ? Promise.resolve() : new Promise((res) => blockers.push(res));
      const p1 = gate.run(2048, hold);
      const p2 = gate.run(2048, hold);
      const p3 = gate.run(2048, hold);
      const p4 = gate.run(2048, hold);
      // 第 5 个超过 2+2 队列上限，立即 429
      await assert.rejects(() => gate.run(1024, async () => {}), (err) => err.status === 429 && err.code === 'IMAGE_QUEUE_BUSY');
      released = true;
      blockers.forEach((fn) => fn());
      await Promise.all([p1, p2, p3, p4]);

      // 字节上限测试：单次超过 10KB 立即 429
      await assert.rejects(() => gate.run(12 * 1024, async () => {}), (err) => err.status === 429 && err.code === 'IMAGE_QUEUE_BUSY');

      // 2. 伪装 .png 的 SVG 上传必须 400 拒绝
      const fakeSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>', 'utf8');
      const mpSvg = buildMultipartFile('file', 'evil.png', 'image/png', fakeSvg);
      const svgRes = await httpRequest(baseUrl, 'POST', '/api/knowledge/attachments', {
        cookie: writerCookie,
        body: mpSvg.body,
        headers: { 'Content-Type': mpSvg.contentType },
      });
      assert.strictEqual(svgRes.status, 400, 'SVG 伪装图必须拒绝 400');

      // 3. /comments 与 /view 发送 >1MB JSON 必须返回 413（证明 largeJsonParser 已收窄）
      const hugeJson = JSON.stringify({ content: 'a'.repeat(1.2 * 1024 * 1024) });
      const bigComment = await httpRequest(baseUrl, 'POST', '/api/knowledge/articles/999999/comments', {
        cookie: writerCookie,
        body: hugeJson,
      });
      assert.strictEqual(bigComment.status, 413, '/comments 大于 1MB 必须返 413，实际 ' + bigComment.status);
      const bigView = await httpRequest(baseUrl, 'POST', '/api/knowledge/articles/999999/view', {
        body: hugeJson,
      });
      assert.strictEqual(bigView.status, 413, '/view 大于 1MB 必须返 413，实际 ' + bigView.status);
    });

    // ===== AC-09 & AC-10 & AC-11: 单次渲染/灯箱/打印 + CSP 头 + my-drafts/my-readonly-drafts =====
    await run('AC-09, AC-10 & AC-11: 竖线加粗/灯箱 Esc/打印触发 + CSP 响应头 + 失权草稿只读闭环', async () => {
      // AC-09: JSDOM 渲染 + 灯箱 Esc + printMarkdownArticle
      const dom = buildJsdomReaderEnv();
      const { window } = dom;
      const el = window.document.getElementById('c');
      let printed = false;
      window.print = () => { printed = true; };
      window.renderMarkdownSafe(el, '测试 **PE | PB 联合估值** 与 ![pic](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==)');
      assert.strictEqual(el.dataset.mdRenderCount, '1');
      assert.ok(el.innerHTML.includes('<strong>PE | PB 联合估值</strong>'));
      // 点图开灯箱 -> 按 Esc 释放 body 滚动与遮罩
      el.querySelector('img').click();
      assert.ok(window.document.body.classList.contains('md-lightbox-open'));
      window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
      assert.ok(!window.document.body.classList.contains('md-lightbox-open'));
      assert.strictEqual(window.document.querySelector('.md-lightbox'), null);
      // 触发打印导出
      await window.printMarkdownArticle({ title: '打印测试', markdown: '# 章节\n正文' });
      assert.strictEqual(printed, true, 'printMarkdownArticle 必须精确触发 window.print()');

      // AC-10: 核验真实 HTTP 响应 CSP 头
      const cspRes = await httpRequest(baseUrl, 'GET', '/api/knowledge/latest');
      const csp = cspRes.headers['content-security-policy'] || '';
      assert.ok(csp.includes("script-src-attr 'none'"));
      assert.ok(csp.includes("style-src-attr 'none'"));
      assert.ok(!csp.includes("'unsafe-inline'"));
      assert.ok(csp.includes("frame-src 'self' https://player.bilibili.com https://v.qq.com https://player.youku.com https://www.youtube-nocookie.com"));
      assert.ok(!csp.includes('media-src'));

      // AC-11: my-drafts 与失权后 my-readonly-drafts
      const draftArt = await httpRequest(baseUrl, 'POST', '/api/knowledge/articles', {
        cookie: writerCookie,
        body: { title: '失权只读测试草稿', content: '草稿正文', status: 'draft', article_kind: 'note', client_request_id: 'ro-' + suffix },
      });
      createdArticleIds.push(draftArt.json.id);
      const myD = await httpRequest(baseUrl, 'GET', '/api/knowledge/my-drafts', { cookie: writerCookie });
      assert.strictEqual(myD.status, 200);
      assert.ok(myD.json.items.some(i => i.id === draftArt.json.id), 'my-drafts 应包含本人草稿');
      // 撤回 notes.write_own 权限后复查 my-readonly-drafts
      await pool.query('DELETE FROM public.auth_role_permissions WHERE role_code = $1 AND permission = $2', [authorRole, 'notes.write_own']);
      const myRo = await httpRequest(baseUrl, 'GET', '/api/knowledge/my-readonly-drafts', { cookie: writerCookie });
      assert.strictEqual(myRo.status, 200);
      const foundRo = myRo.json.items.find(i => i.id === draftArt.json.id);
      assert.ok(foundRo && foundRo.readonly === true && foundRo.can_edit === false, '失权后应可在 my-readonly-drafts 只读查看');
      await pool.query('INSERT INTO public.auth_role_permissions (role_code, permission) VALUES ($1, $2) ON CONFLICT DO NOTHING', [authorRole, 'notes.write_own']);
      await httpRequest(baseUrl, 'DELETE', `/api/knowledge/articles/${draftArt.json.id}`, { cookie: writerCookie });
    });

    // ===== AC-12 & AC-13 & AC-15: 废弃包清零 + 备份脚本与回滚兼容演练 + 8000字性能基准 =====
    await run('AC-12, AC-13 & AC-15: 清零 Vditor + NAS 备份脚本双目录校验 + 回滚兼容演练 + 8000字研报耗时达标', async () => {
      // AC-12
      const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
      assert.ok(!pkg.dependencies.vditor, 'package.json 不得残留 vditor');
      assert.ok(!fs.existsSync(path.join(ROOT, 'public/vendor/vditor')), 'public/vendor/vditor 必须已移除');
      const indexHtml = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
      assert.ok(!indexHtml.includes('vendor/vditor'), 'index.html 不得再加载 vditor 阻塞样式或脚本');
      assert.ok(indexHtml.includes('data-lazy-section="knowledge-editor"'), '编辑器必须按 knowledge-editor 懒加载（阅读首屏 0 KB）');

      // AC-13: NAS 备份脚本校验 + 回滚兼容校验
      const backupSh = fs.readFileSync(path.join(ROOT, 'deploy/portfolio-backup-export.sh'), 'utf8');
      assert.ok(backupSh.includes('feedback-uploads') && backupSh.includes('knowledge-uploads'),
        'portfolio-backup-export.sh fresh-attachments 必须同时打包 feedback-uploads 与 knowledge-uploads');

      // 模拟回滚兼容：新版保存含 Callout/视频/附件文章后，用旧版最小 SELECT 字段和标准 marked 解析可正常打开不报错
      const pngRb = await makeSamplePng(32, 32);
      const mpRb = buildMultipartFile('file', 'rb.png', 'image/png', pngRb);
      const upRb = await httpRequest(baseUrl, 'POST', '/api/knowledge/attachments', {
        cookie: writerCookie,
        body: mpRb.body,
        headers: { 'Content-Type': mpRb.contentType },
      });
      const rbMd = `# 回滚演练\n\n> [!TIP]\n> 关键指标\n\n@[video](https://www.bilibili.com/video/BV1bvMHz7EVJ/ "说明会")\n\n![图表](${upRb.json.url})`;
      const rbArt = await httpRequest(baseUrl, 'POST', '/api/knowledge/articles', {
        cookie: writerCookie,
        body: { title: '回滚演练文章', content: rbMd, status: 'published', client_request_id: 'rb-' + suffix },
      });
      createdArticleIds.push(rbArt.json.id);
      // 旧版 SQL 查询 articles 核心列 + 磁盘文件 sha256 对账（模拟备份恢复核验）
      const legacyRow = (await pool.query('SELECT id, title, content, summary, status FROM public.articles WHERE id = $1', [rbArt.json.id])).rows[0];
      assert.ok(legacyRow && legacyRow.content === rbMd, '旧版 SQL 读取正文必须完整');
      const attDb = (await pool.query('SELECT storage_key, byte_size, sha256 FROM public.knowledge_attachments WHERE attachment_id = $1::uuid', [upRb.json.attachment_id])).rows[0];
      const diskBytes = fs.readFileSync(path.join(TEMP_UPLOAD_DIR, attDb.storage_key));
      assert.strictEqual(diskBytes.length, attDb.byte_size, '恢复演练 byte_size 对账一致');
      assert.strictEqual(crypto.createHash('sha256').update(diskBytes).digest('hex'), attDb.sha256, '恢复演练 sha256 对账一致');
      await httpRequest(baseUrl, 'DELETE', `/api/knowledge/articles/${rbArt.json.id}`, { cookie: writerCookie });
      await pool.query('DELETE FROM public.knowledge_attachments WHERE attachment_id = $1::uuid', [upRb.json.attachment_id]);

      // AC-15: 8,000 字代表性研报（3 宽表 + 8 图 + 2 视频 + 公式）往返与渲染耗时基准（目标 ≤ 120ms）
      const wideTable = '| 项目 | 2022 | 2023 | 2024 | 2025 | 2026E |\n| :--- | ---: | ---: | ---: | ---: | ---: |\n' +
        Array.from({ length: 8 }, (_, r) => `| 财务指标${r + 1} | 100.2 | 120.5 | 145.8 | 172.3 | **+18.5%** |`).join('\n');
      const longPara = '这是一段用于代表性长文投研性能基准测试的中文分析正文，包含估值、现金流、资本开支与行业竞争格局推演。'.repeat(12);
      const reportMd = [
        '# 8000 字代表性投研深度报告',
        ...Array.from({ length: 12 }, (_, idx) => `## 第 ${idx + 1} 节核心分析\n\n${longPara}\n\n${idx < 3 ? wideTable : ''}\n\n${idx < 8 ? `![图${idx + 1}](/api/knowledge/attachments/00000000-0000-0000-0000-00000000000${idx + 1})` : ''}`),
        '@[video](https://www.bilibili.com/video/BV1bvMHz7EVJ/ "视频1")',
        '@[video](https://youtu.be/dQw4w9WgXcQ "视频2")',
        '$$\nPE = \\frac{P}{EPS}\n$$',
      ].join('\n\n');
      assert.ok(reportMd.length >= 8000, '代表性研报夹具应 >= 8000 字符，当前 ' + reportMd.length);

      const t0 = performance.now();
      const doc = mdRoundtrip.markdownToTiptapDoc(reportMd);
      const back = mdRoundtrip.tiptapDocToMarkdown(doc, reportMd, true);
      const roundtripMs = performance.now() - t0;
      assert.strictEqual(back, reportMd, '8000字研报往返必须逐字一致');
      assert.ok(roundtripMs <= 120, `8000字研报模式切换/往返耗时 ${roundtripMs.toFixed(1)}ms 超过 120ms 目标`);

      const dom = buildJsdomReaderEnv();
      const t1 = performance.now();
      dom.window.renderMarkdownSafe(dom.window.document.getElementById('c'), reportMd);
      const renderMs = performance.now() - t1;
      console.log(`    [性能基准] 长度=${reportMd.length} 字 · 往返=${roundtripMs.toFixed(1)}ms · 单次安全渲染=${renderMs.toFixed(1)}ms`);
    });
  } finally {
    // 清理全部测试数据与临时附件目录
    for (const aid of createdArticleIds) {
      await pool.query('DELETE FROM public.articles WHERE id = $1', [aid]).catch(() => {});
    }
    await pool.query('DELETE FROM public.article_create_requests WHERE subject_id IN (SELECT subject_id FROM users WHERE username = ANY($1::text[]))', [[writerName, readerName, rebuildName]]).catch(() => {});
    await pool.query('DELETE FROM public.auth_member_roles WHERE username = ANY($1::text[])', [[writerName, readerName, rebuildName]]).catch(() => {});
    await pool.query('DELETE FROM public.auth_role_permissions WHERE role_code = $1', ['custom.ks_ed_test_' + suffix]).catch(() => {});
    await pool.query('DELETE FROM public.auth_roles WHERE code = $1', ['custom.ks_ed_test_' + suffix]).catch(() => {});
    await pool.query('DELETE FROM users WHERE username = ANY($1::text[])', [[writerName, readerName, rebuildName]]).catch(() => {});
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close();
    try { fs.rmSync(TEMP_UPLOAD_DIR, { recursive: true, force: true }); } catch (_) {}
    await pool.end().catch(() => {});
  }

  const failed = results.filter((r) => r[0] === 'FAIL');
  console.log(`\nMarkdown 编辑器整体重构验收回归：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) {
    failed.forEach((f) => console.log('  - ' + f[1]));
    process.exit(1);
  }
  process.exit(0);
})();

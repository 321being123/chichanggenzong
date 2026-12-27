// ========== 知识分享开放发文 API 真实 PostgreSQL 跨层集成回归（迁移 256，2026-12-13） ==========
// 覆盖：个人中心密钥创建（仅存 SHA-256 哈希）、无权限拒绝、Bearer 鉴权与实时 RBAC 撤权联动、
//       Upsert 首次发布（「证券分析」分类 + 个股绑定 + 关注者首发通知）、二次修订原地更新（保留发布时间与零重复通知）、
//       expected_revision 409 冲突、异主 403、已发布禁降草稿、同形代码隔离（00700.HK vs 000700.SZ）、
//       受控 WebP 图片上传与文章引用落库、分类/证券预检接口。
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

const TEMP_UPLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'open-ks-att-'));
process.env.KNOWLEDGE_UPLOAD_DIR = TEMP_UPLOAD_DIR;

const { pool, initSchema, hashPwd } = require('../db');
const { csrfMiddleware, securityHeaders } = require('../middleware/security');
const accessControl = require('../services/accessControl');
const profileRouter = require('../routes/profile');
const openKnowledgeRouter = require('../routes/openKnowledge');
const knowledgeRouter = require('../routes/knowledge');
const { TOXIC_FIXTURES } = require('./helpers/regression-harness');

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
  app.post('/api/open/knowledge/articles/upsert', express.json({ limit: '6mb' }));
  app.use(express.json({ limit: '1mb' }));
  app.use(session({
    secret: 'test-open-knowledge-secret',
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
  app.use(csrfMiddleware);
  app.use('/api', profileRouter);
  app.use('/api/open/knowledge', openKnowledgeRouter);
  app.use('/api/knowledge', knowledgeRouter);
  app.use((err, _req, res, _next) => {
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
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, body: buf, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function buildMultipart(fieldName, filename, mimeType, fileBuffer) {
  const boundary = '----OpenKsBoundary' + crypto.randomBytes(6).toString('hex');
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\nContent-Type: ${mimeType}\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([head, fileBuffer, tail]),
  };
}

async function createUserWithRole(username, roleCodes) {
  const pwd = hashPwd('TestPass123!');
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, password, role, status, auth_version, nickname)
     VALUES ($1, $2, 'user', 'active', 1, $3)
     RETURNING username, subject_id::text AS subject_id, auth_version`,
    [username, pwd, username + '_nick'],
  );
  const user = rows[0];
  for (const roleCode of roleCodes) {
    await pool.query(
      `INSERT INTO public.auth_member_roles (username, subject_id, role_code, granted_by)
       VALUES ($1, $2::uuid, $3, 'test-suite')
       ON CONFLICT DO NOTHING`,
      [username, user.subject_id, roleCode],
    );
  }
  return user;
}

async function loginAs(baseUrl, user) {
  const res = await httpRequest(baseUrl, 'POST', '/test-login', {
    headers: { Origin: baseUrl },
    body: {
      username: user.username,
      role: 'user',
      authVersion: user.auth_version,
      subjectId: user.subject_id,
    },
  });
  assert.strictEqual(res.status, 200);
  const setCookie = res.headers['set-cookie'];
  return Array.isArray(setCookie) ? setCookie[0].split(';')[0] : String(setCookie || '').split(';')[0];
}

async function ensureInstrument({ canonicalCode, market, exchange, name, currency, companyName }, createdTrackers) {
  const existing = await pool.query(
    `SELECT instrument_id::text AS instrument_id FROM core.instruments WHERE upper(canonical_code) = upper($1) LIMIT 1`,
    [canonicalCode],
  );
  if (existing.rows[0]) return existing.rows[0].instrument_id;

  const countryCode = String(market || '').toUpperCase() === 'HK' ? 'HK' : 'CN';
  const comp = await pool.query(
    `INSERT INTO core.companies (legal_name, short_name, country_code)
     VALUES ($1, $2, $3)
     ON CONFLICT (country_code, legal_name) DO UPDATE SET short_name = EXCLUDED.short_name
     RETURNING company_id::text AS company_id, (xmax = 0) AS inserted`,
    [companyName || name, name, countryCode],
  );
  const companyId = comp.rows[0].company_id;
  if (comp.rows[0].inserted && createdTrackers) createdTrackers.companyIds.push(companyId);
  const ins = await pool.query(
    `INSERT INTO core.instruments (canonical_code, exchange_code, market, asset_class, name, currency_code, status)
     VALUES ($1, $2, $3, 'stock', $4, $5, 'listed')
     RETURNING instrument_id::text AS instrument_id`,
    [canonicalCode, exchange, market, name, currency],
  );
  const instrumentId = ins.rows[0].instrument_id;
  if (createdTrackers) createdTrackers.instrumentIds.push(instrumentId);
  await pool.query(
    `INSERT INTO core.company_instruments (company_id, instrument_id, relation_type)
     VALUES ($1::bigint, $2::bigint, 'issued_by')
     ON CONFLICT DO NOTHING`,
    [companyId, instrumentId],
  );
  return instrumentId;
}

async function main() {
  console.log('=== 开放发文 API 真实 PostgreSQL 跨层集成回归 ===');
  await initSchema();
  await accessControl.syncBuiltinRoles();

  const suffix = crypto.randomBytes(4).toString('hex');
  const writerName = 'open_writer_' + suffix;
  const otherWriterName = 'open_other_' + suffix;
  const plainUserName = 'open_plain_' + suffix;
  const watcherName = 'open_watcher_' + suffix;
  const createdCategoryIds = [];
  const createdArticleIds = [];
  const createdTrackers = { instrumentIds: [], companyIds: [] };

  const app = buildTestApp();
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const writer = await createUserWithRole(writerName, ['role.research_author']);
    const otherWriter = await createUserWithRole(otherWriterName, ['role.research_author']);
    const plainUser = await createUserWithRole(plainUserName, []);
    const watcher = await createUserWithRole(watcherName, []);

    const writerCookie = await loginAs(baseUrl, writer);
    const otherCookie = await loginAs(baseUrl, otherWriter);
    const plainCookie = await loginAs(baseUrl, plainUser);

    // 准备「证券分析」分类（若库中已有则复用，否则新建并在 finally 清理）
    let secCatId;
    const catCheck = await pool.query(`SELECT id FROM public.article_categories WHERE lower(btrim(name)) = lower('证券分析') LIMIT 1`);
    if (catCheck.rows[0]) {
      secCatId = catCheck.rows[0].id;
    } else {
      const catIns = await pool.query(
        `INSERT INTO public.article_categories (name, parent_id, sort_order, owner_username)
         VALUES ('证券分析', NULL, 10, $1) RETURNING id`,
        [writerName],
      );
      secCatId = catIns.rows[0].id;
      createdCategoryIds.push(secCatId);
    }

    // 准备股票主档（易鑫集团 02858.HK + 同形代码 00700.HK / 000700.SZ）
    const yixinId = await ensureInstrument({
      canonicalCode: '02858.HK', market: 'HK', exchange: 'HKEX',
      name: '易鑫集团', currency: 'HKD', companyName: '易鑫集团有限公司',
    }, createdTrackers);
    await ensureInstrument({
      canonicalCode: TOXIC_FIXTURES.HOMOMORPHIC_CODES.hkStock, market: 'HK', exchange: 'HKEX',
      name: '腾讯控股', currency: 'HKD', companyName: '腾讯控股有限公司',
    }, createdTrackers);
    await ensureInstrument({
      canonicalCode: TOXIC_FIXTURES.HOMOMORPHIC_CODES.cnStock, market: 'CN', exchange: 'SZSE',
      name: '模塑科技', currency: 'CNY', companyName: '江南模塑科技股份有限公司',
    }, createdTrackers);

    // 让 watcher 关注易鑫集团，验证首次发布通知且更新不重复通知
    await pool.query(
      `INSERT INTO public.stock_watchlist (username, ts_code, name)
       VALUES ($1, '02858.HK', '易鑫集团')
       ON CONFLICT DO NOTHING`,
      [watcherName],
    );

    let writerToken = '';
    let writerTokenId = '';
    let otherToken = '';
    let uploadedAttachmentUrl = '';
    let createdArticleId = null;
    let firstPublishedAt = null;
    let firstShareToken = null;
    const externalId = `cunzai/dkzk12:test_${suffix}`;

    await run('1. 个人中心密钥权限与哈希落库：普通用户仅可见持仓作用域且禁建发文密钥，研究作者创建后库内仅存 SHA-256 哈希', async () => {
      const plainList = await httpRequest(baseUrl, 'GET', '/api/profile/api-tokens', { cookie: plainCookie });
      assert.strictEqual(plainList.status, 200);
      assert.strictEqual(plainList.json.canManage, true);
      assert.ok((plainList.json.availableScopes || []).every(s => s.scope === 'portfolio.accounts.read'), '普通用户不得看到任何发文作用域');

      const plainCreate = await httpRequest(baseUrl, 'POST', '/api/profile/api-tokens', {
        cookie: plainCookie,
        headers: { Origin: baseUrl },
        body: { name: '非法尝试' },
      });
      assert.strictEqual(plainCreate.status, 403);

      const plainKnowledgeCreate = await httpRequest(baseUrl, 'POST', '/api/profile/api-tokens', {
        cookie: plainCookie,
        headers: { Origin: baseUrl },
        body: { name: '越权申请发文', scopes: ['knowledge.research.write'] },
      });
      assert.strictEqual(plainKnowledgeCreate.status, 403);

      const created = await httpRequest(baseUrl, 'POST', '/api/profile/api-tokens', {
        cookie: writerCookie,
        headers: { Origin: baseUrl },
        body: { name: '语雀个股发文脚本' },
      });
      assert.strictEqual(created.status, 201, '研究作者应可创建发文密钥：' + JSON.stringify(created.json));
      assert.ok(created.json.token.startsWith('cz_pat_'));
      writerToken = created.json.token;
      writerTokenId = created.json.item.token_id;

      // 核对库内不存明文，存 64 位 SHA-256 哈希与 AES-256-GCM 密文（#261）
      const dbRow = await pool.query(
        `SELECT token_hash, token_prefix, token_ciphertext, subject_id::text AS subject_id FROM public.user_api_tokens WHERE token_id = $1::uuid`,
        [writerTokenId],
      );
      assert.strictEqual(dbRow.rows.length, 1);
      assert.notStrictEqual(dbRow.rows[0].token_hash, writerToken);
      assert.strictEqual(dbRow.rows[0].token_hash, crypto.createHash('sha256').update(writerToken).digest('hex'));
      assert.strictEqual(dbRow.rows[0].subject_id, writer.subject_id);
      assert.ok(String(dbRow.rows[0].token_ciphertext || '').startsWith('enc:v1:'), '新密钥必须落库 AES-256-GCM 密文');
      assert.ok(!String(dbRow.rows[0].token_ciphertext).includes(writerToken), '密文字段严禁包含明文密钥');

      // 列表仅暴露 can_copy=true，不透出明文与密文；所有者调用 reveal 可取回完整明文，他人 404
      const writerList = await httpRequest(baseUrl, 'GET', '/api/profile/api-tokens', { cookie: writerCookie });
      assert.strictEqual(writerList.status, 200);
      const listedItem = (writerList.json.items || []).find(i => i.token_id === writerTokenId);
      assert.ok(listedItem && listedItem.can_copy === true, '有效新密钥在列表中应标记 can_copy=true');
      assert.strictEqual(listedItem.token, undefined, '列表接口严禁返回明文');
      assert.strictEqual(listedItem.token_ciphertext, undefined, '列表接口严禁返回密文');

      const revealOk = await httpRequest(baseUrl, 'POST', `/api/profile/api-tokens/${writerTokenId}/reveal`, {
        cookie: writerCookie,
        headers: { Origin: baseUrl },
      });
      assert.strictEqual(revealOk.status, 200, '所有者应可在有效期内复制明文密钥');
      assert.strictEqual(revealOk.json.token, writerToken);

      const revealOther = await httpRequest(baseUrl, 'POST', `/api/profile/api-tokens/${writerTokenId}/reveal`, {
        cookie: otherCookie,
        headers: { Origin: baseUrl },
      });
      assert.strictEqual(revealOther.status, 404, '非所有者不得复制他人密钥');

      const otherCreated = await httpRequest(baseUrl, 'POST', '/api/profile/api-tokens', {
        cookie: otherCookie,
        headers: { Origin: baseUrl },
        body: { name: '另一作者密钥' },
      });
      assert.strictEqual(otherCreated.status, 201);
      otherToken = otherCreated.json.token;
    });

    await run('2. 鉴权与预检：无 Bearer 拒绝、Cookie 无法直接访问、分类与证券身份预检正常', async () => {
      const cookieOnly = await httpRequest(baseUrl, 'GET', '/api/open/knowledge/categories', { cookie: writerCookie });
      assert.strictEqual(cookieOnly.status, 401, '/api/open/* 严禁接受 Cookie Session 鉴权');

      const cats = await httpRequest(baseUrl, 'GET', '/api/open/knowledge/categories', {
        headers: { Authorization: 'Bearer ' + writerToken },
      });
      assert.strictEqual(cats.status, 200);
      assert.ok(cats.json.items.some(c => c.id === secCatId && c.name === '证券分析'));

      const resolvedHk = await httpRequest(baseUrl, 'GET', '/api/open/knowledge/securities/resolve?q=02858.HK', {
        headers: { Authorization: 'Bearer ' + writerToken },
      });
      assert.strictEqual(resolvedHk.status, 200);
      assert.strictEqual(resolvedHk.json.exact, true);
      assert.strictEqual(resolvedHk.json.security.code, '02858.HK');

      // 同形代码隔离验证：00700.HK 与 000700.SZ 精确区分，互不串标
      const resHk700 = await httpRequest(baseUrl, 'GET', '/api/open/knowledge/securities/resolve?q=00700.HK', {
        headers: { Authorization: 'Bearer ' + writerToken },
      });
      const resCn700 = await httpRequest(baseUrl, 'GET', '/api/open/knowledge/securities/resolve?q=000700.SZ', {
        headers: { Authorization: 'Bearer ' + writerToken },
      });
      assert.strictEqual(resHk700.json.security.code, '00700.HK');
      assert.strictEqual(resCn700.json.security.code, '000700.SZ');
    });

    await run('3. 受控图片上传：本地 PNG 经开放接口转存为站内 WebP 附件', async () => {
      const pngBuf = await sharp({
        create: { width: 16, height: 16, channels: 3, background: { r: 30, g: 120, b: 200 } },
      }).png().toBuffer();
      const mp = buildMultipart('file', 'yixin-chart.png', 'image/png', pngBuf);
      const up = await httpRequest(baseUrl, 'POST', '/api/open/knowledge/attachments', {
        headers: {
          Authorization: 'Bearer ' + writerToken,
          'Content-Type': mp.contentType,
        },
        body: mp.body,
      });
      assert.ok(up.status === 200 || up.status === 201, '图片上传应成功：' + JSON.stringify(up.json));
      assert.ok(up.json.url.startsWith('/api/knowledge/attachments/'));
      assert.strictEqual(up.json.mime_type, 'image/webp');
      uploadedAttachmentUrl = up.json.url;
    });

    await run('4. Upsert 首次发布：自动归入「证券分析」+ 绑定 02858.HK + 关联附件 + 触发关注者首发通知', async () => {
      const res = await httpRequest(baseUrl, 'POST', '/api/open/knowledge/articles/upsert', {
        headers: { Authorization: 'Bearer ' + writerToken },
        body: {
          source: 'yuque',
          external_id: externalId,
          external_url: 'https://www.yuque.com/cunzai/dkzk12/yixin-test',
          title: '易鑫集团（2026年12月13日）：PE 2.2 倍真便宜吗？',
          content: `# 易鑫集团（2026年12月13日）：PE 2.2 倍真便宜吗？\n\n![估值对比](${uploadedAttachmentUrl})\n\n## 一、基本指标\n正文内容测试。`,
          securities: ['02858.HK'],
          status: 'published',
        },
      });
      assert.strictEqual(res.status, 201, '首次推送应返回 201：' + JSON.stringify(res.json));
      assert.strictEqual(res.json.action, 'created');
      assert.strictEqual(res.json.status, 'published');
      assert.strictEqual(res.json.revision, 1);
      assert.strictEqual(res.json.category_id, secCatId);
      assert.strictEqual(res.json.category_name, '证券分析');
      assert.ok(res.json.entity_links.some(l => l.code === '02858.HK'));
      assert.ok(res.json.notified >= 1, '首次发布必须通知关注 02858.HK 的 watcher 用户');

      createdArticleId = res.json.id;
      createdArticleIds.push(createdArticleId);
      firstShareToken = res.json.share_token;

      // 核对库内附件引用与 H1 去重、published_at
      const artRow = await pool.query(
        `SELECT content, published_at, watcher_notified_at FROM public.articles WHERE id = $1`,
        [createdArticleId],
      );
      assert.ok(!artRow.rows[0].content.startsWith('# 易鑫集团'), '首行重复 H1 应被剥离');
      assert.ok(artRow.rows[0].published_at);
      assert.ok(artRow.rows[0].watcher_notified_at);
      firstPublishedAt = artRow.rows[0].published_at.toISOString();

      const attRefs = await pool.query(
        `SELECT COUNT(*)::int AS c FROM public.knowledge_attachment_refs WHERE article_id = $1`,
        [createdArticleId],
      );
      assert.strictEqual(attRefs.rows[0].c, 1, '正文引用的站内附件必须写入 knowledge_attachment_refs');

      // 核对关联标的在 article_entity_links 精确绑定 yixinId
      const linkRow = await pool.query(
        `SELECT instrument_id::text AS instrument_id FROM public.article_entity_links WHERE article_id = $1`,
        [createdArticleId],
      );
      assert.strictEqual(linkRow.rows[0].instrument_id, yixinId);
    });

    await run('5. Upsert 幂等修订更新：原地更新 revision+1、保留 published_at/share_token、零重复通知、冲突与越权拦截', async () => {
      // 另一作者尝试更新同一 external_id -> 403
      const hijack = await httpRequest(baseUrl, 'POST', '/api/open/knowledge/articles/upsert', {
        headers: { Authorization: 'Bearer ' + otherToken },
        body: {
          source: 'yuque',
          external_id: externalId,
          title: '试图篡改',
          content: '非法覆盖',
          securities: ['02858.HK'],
          status: 'published',
        },
      });
      assert.strictEqual(hijack.status, 403);
      assert.strictEqual(hijack.json.code, 'ARTICLE_OWNER_MISMATCH');

      // 已发布文章试图降为 draft -> 403
      const downgrade = await httpRequest(baseUrl, 'POST', '/api/open/knowledge/articles/upsert', {
        headers: { Authorization: 'Bearer ' + writerToken },
        body: {
          source: 'yuque',
          external_id: externalId,
          title: '易鑫集团（2026年12月13日）：修订版',
          content: '修订正文',
          securities: ['02858.HK'],
          status: 'draft',
        },
      });
      assert.strictEqual(downgrade.status, 403);
      assert.strictEqual(downgrade.json.code, 'CANNOT_DOWNGRADE_PUBLISHED');

      // 错误 expected_revision -> 409
      const conflict = await httpRequest(baseUrl, 'POST', '/api/open/knowledge/articles/upsert', {
        headers: { Authorization: 'Bearer ' + writerToken },
        body: {
          source: 'yuque',
          external_id: externalId,
          title: '易鑫集团（2026年12月13日）：修订版',
          content: '修订正文',
          securities: ['02858.HK'],
          status: 'published',
          expected_revision: 99,
        },
      });
      assert.strictEqual(conflict.status, 409);
      assert.strictEqual(conflict.json.code, 'ARTICLE_REVISION_CONFLICT');
      assert.strictEqual(conflict.json.current_revision, 1);

      // 正确修订更新 -> 200，原地递增 revision=2，零重复通知，保留原 published_at 与 share_token
      const updated = await httpRequest(baseUrl, 'POST', '/api/open/knowledge/articles/upsert', {
        headers: { Authorization: 'Bearer ' + writerToken },
        body: {
          source: 'yuque',
          external_id: externalId,
          title: '易鑫集团（2026年12月13日）：修订版',
          content: `![估值对比](${uploadedAttachmentUrl})\n\n## 修订补充\n更新了三季报口径。`,
          securities: ['02858.HK'],
          status: 'published',
          expected_revision: 1,
        },
      });
      assert.strictEqual(updated.status, 200);
      assert.strictEqual(updated.json.action, 'updated');
      assert.strictEqual(updated.json.id, createdArticleId);
      assert.strictEqual(updated.json.revision, 2);
      assert.strictEqual(updated.json.share_token, firstShareToken);
      assert.strictEqual(updated.json.notified, 0, '更新已发布文章绝不能重复发通知');

      const artAfter = await pool.query(`SELECT published_at FROM public.articles WHERE id = $1`, [createdArticleId]);
      assert.strictEqual(artAfter.rows[0].published_at.toISOString(), firstPublishedAt, '修订更新必须保留原 published_at');
    });

    await run('6. 分类缺失与非法股票代码拒绝，不静默建未分类或猜代码', async () => {
      const badCat = await httpRequest(baseUrl, 'POST', '/api/open/knowledge/articles/upsert', {
        headers: { Authorization: 'Bearer ' + writerToken },
        body: {
          source: 'yuque',
          external_id: `cunzai/dkzk12:badcat_${suffix}`,
          title: '不存在的分类',
          content: '正文',
          category_name: '根本不存在的分类_' + suffix,
          securities: ['02858.HK'],
          status: 'published',
        },
      });
      assert.strictEqual(badCat.status, 400);
      assert.strictEqual(badCat.json.code, 'CATEGORY_NOT_FOUND');

      const badStock = await httpRequest(baseUrl, 'POST', '/api/open/knowledge/articles/upsert', {
        headers: { Authorization: 'Bearer ' + writerToken },
        body: {
          source: 'yuque',
          external_id: `cunzai/dkzk12:badstk_${suffix}`,
          title: '不存在的股票',
          content: '正文',
          securities: ['99999.HK'],
          status: 'published',
        },
      });
      assert.ok(badStock.status === 400 || badStock.status === 404);
      assert.strictEqual(badStock.json.code, 'SECURITY_NOT_FOUND');
    });

    await run('7. 实时撤权与密钥吊销联动：撤销角色权限或吊销密钥后立即拦截', async () => {
      // 后台撤掉 writer 的研究作者角色 -> 虽密钥未吊销，但发文立刻 403
      await pool.query(`DELETE FROM public.auth_member_roles WHERE subject_id = $1::uuid`, [writer.subject_id]);
      const afterRoleRevoke = await httpRequest(baseUrl, 'POST', '/api/open/knowledge/articles/upsert', {
        headers: { Authorization: 'Bearer ' + writerToken },
        body: {
          source: 'yuque',
          external_id: externalId,
          title: '撤权后尝试更新',
          content: '应被实时 RBAC 拒绝',
          securities: ['02858.HK'],
          status: 'published',
        },
      });
      assert.strictEqual(afterRoleRevoke.status, 403);
      assert.strictEqual(afterRoleRevoke.json.code, 'PERMISSION_DENIED');

      // 恢复角色后再从个人中心吊销密钥 -> 立刻 401 REVOKED_API_TOKEN
      await pool.query(
        `INSERT INTO public.auth_member_roles (username, subject_id, role_code, granted_by) VALUES ($1, $2::uuid, 'role.research_author', 'test')`,
        [writerName, writer.subject_id],
      );
      const revRes = await httpRequest(baseUrl, 'DELETE', `/api/profile/api-tokens/${writerTokenId}`, {
        cookie: writerCookie,
        headers: { Origin: baseUrl },
      });
      assert.strictEqual(revRes.status, 200);

      const afterTokenRevoke = await httpRequest(baseUrl, 'GET', '/api/open/knowledge/categories', {
        headers: { Authorization: 'Bearer ' + writerToken },
      });
      assert.strictEqual(afterTokenRevoke.status, 401);
      assert.strictEqual(afterTokenRevoke.json.code, 'REVOKED_API_TOKEN');

      const revealRevoked = await httpRequest(baseUrl, 'POST', `/api/profile/api-tokens/${writerTokenId}/reveal`, {
        cookie: writerCookie,
        headers: { Origin: baseUrl },
      });
      assert.strictEqual(revealRevoked.status, 400, '已吊销密钥不得再通过 reveal 复制');
      assert.strictEqual(revealRevoked.json.code, 'REVOKED_API_TOKEN');
    });

    await run('8. #261 真实 PG 外部发文密钥重命名 + 历史无密文密钥一键换发（rotate）与越权隔离', async () => {
      // 创建一个模拟迁移 257 之前的历史旧密钥（无密文且名称含「语雀」）
      const legacyCreate = await httpRequest(baseUrl, 'POST', '/api/profile/api-tokens', {
        cookie: writerCookie,
        headers: { Origin: baseUrl },
        body: { name: '本地语雀发文脚本' },
      });
      assert.strictEqual(legacyCreate.status, 201);
      const legacyId = legacyCreate.json.item.token_id;
      await pool.query('UPDATE public.user_api_tokens SET token_ciphertext = NULL WHERE token_id = $1::uuid', [legacyId]);

      // 异主不得重命名或换发
      const otherRename = await httpRequest(baseUrl, 'PATCH', `/api/profile/api-tokens/${legacyId}`, {
        cookie: otherCookie,
        headers: { Origin: baseUrl },
        body: { name: '越权改名' },
      });
      assert.strictEqual(otherRename.status, 404);
      const otherRotate = await httpRequest(baseUrl, 'POST', `/api/profile/api-tokens/${legacyId}/rotate`, {
        cookie: otherCookie,
        headers: { Origin: baseUrl },
        body: {},
      });
      assert.strictEqual(otherRotate.status, 404);

      // 本人重命名成功
      const renamed = await httpRequest(baseUrl, 'PATCH', `/api/profile/api-tokens/${legacyId}`, {
        cookie: writerCookie,
        headers: { Origin: baseUrl },
        body: { name: '本地语雀临时名' },
      });
      assert.strictEqual(renamed.status, 200);
      assert.strictEqual(renamed.json.item.name, '本地语雀临时名');
      assert.strictEqual(renamed.json.item.can_copy, false);

      // 一键换发（不传名时自动去除「语雀」字样，自动吊销旧密钥并加密留存新密钥）
      const rotated = await httpRequest(baseUrl, 'POST', `/api/profile/api-tokens/${legacyId}/rotate`, {
        cookie: writerCookie,
        headers: { Origin: baseUrl },
        body: {},
      });
      assert.strictEqual(rotated.status, 201);
      assert.strictEqual(rotated.json.revoked_token_id, legacyId);
      assert.strictEqual(rotated.json.item.can_copy, true);
      assert.ok(!rotated.json.item.name.includes('语雀'), '换发默认名应自动清除「语雀」字样');

      // 新密钥支持 reveal 且与返回明文一致；旧密钥已被吊销不可再用
      const revealedNew = await httpRequest(baseUrl, 'POST', `/api/profile/api-tokens/${rotated.json.item.token_id}/reveal`, {
        cookie: writerCookie,
        headers: { Origin: baseUrl },
      });
      assert.strictEqual(revealedNew.status, 200);
      assert.strictEqual(revealedNew.json.token, rotated.json.token);

      const oldBearer = await httpRequest(baseUrl, 'GET', '/api/open/knowledge/categories', {
        headers: { Authorization: 'Bearer ' + legacyCreate.json.token },
      });
      assert.strictEqual(oldBearer.status, 401);
      assert.strictEqual(oldBearer.json.code, 'REVOKED_API_TOKEN');
    });

    await run('9. #270 迁移 258：未手动排序分类默认按时间由近到远，首次拖拽后锁定手动顺序且不报 409', async () => {
      // 给 writer 补齐投资笔记写权限以验证分类拖拽排序
      await pool.query(
        `INSERT INTO public.auth_member_roles (username, subject_id, role_code, granted_by)
         VALUES ($1, $2::uuid, 'role.notes_author', 'test')
         ON CONFLICT DO NOTHING`,
        [writerName, writer.subject_id],
      );
      const catRes = await pool.query(
        `INSERT INTO public.article_categories (name, sort_order, owner_username)
         VALUES ($1, 99, $2) RETURNING id, manual_sort_enabled`,
        ['排序测试分类_' + suffix, writerName],
      );
      const catId = catRes.rows[0].id;
      createdCategoryIds.push(catId);
      assert.strictEqual(catRes.rows[0].manual_sort_enabled, false, '新建分类默认 manual_sort_enabled=false');

      const aOld = await pool.query(
        `INSERT INTO public.articles (title, content, summary, category_id, status, share_token, author_username, author_subject_id, published_at, sort_order, article_kind, revision)
         VALUES ('旧文章', 'old', 'old', $1, 'published', $2, $3, $4::uuid, '2026-11-01T00:00:00Z', 100, 'note', 1) RETURNING id`,
        [catId, 'tok_old_' + suffix, writerName, writer.subject_id],
      );
      const aNew = await pool.query(
        `INSERT INTO public.articles (title, content, summary, category_id, status, share_token, author_username, author_subject_id, published_at, sort_order, article_kind, revision)
         VALUES ('新文章', 'new', 'new', $1, 'published', $2, $3, $4::uuid, '2026-12-13T10:00:00Z', 110, 'note', 1) RETURNING id`,
        [catId, 'tok_new_' + suffix, writerName, writer.subject_id],
      );
      const oldId = aOld.rows[0].id;
      const newId = aNew.rows[0].id;
      createdArticleIds.push(oldId, newId);

      // 1) 未调整过排序时，按时间由近到远排序（新文章在前，旧文章在后）
      const listBefore = await httpRequest(baseUrl, 'GET', `/api/knowledge/articles?category_id=${catId}`, {
        cookie: writerCookie,
      });
      assert.strictEqual(listBefore.status, 200);
      assert.deepStrictEqual(listBefore.json.map(a => a.id), [newId, oldId], '未手动排序分类必须按发布时间由近到远排序');
      const orderVer = listBefore.headers['x-order-version'];
      assert.ok(orderVer, '应返回规范化的 X-Order-Version');

      // 2) 手动拖拽把「旧文章」放到「新文章」前面（即便与 id 递增序相同，也不得弹回！）
      const reord = await httpRequest(baseUrl, 'PUT', '/api/knowledge/articles/reorder', {
        cookie: writerCookie,
        headers: { Origin: baseUrl },
        body: { category_id: catId, article_ids: [oldId, newId], expected_order_version: orderVer },
      });
      assert.strictEqual(reord.status, 200, '首次在未排序分类中拖拽不得报 409 ORDER_VERSION_CONFLICT');

      const catAfter = await pool.query('SELECT manual_sort_enabled FROM public.article_categories WHERE id = $1', [catId]);
      assert.strictEqual(catAfter.rows[0].manual_sort_enabled, true, '手动重排后该分类应标记 manual_sort_enabled=true');

      const listAfter = await httpRequest(baseUrl, 'GET', `/api/knowledge/articles?category_id=${catId}`, {
        cookie: writerCookie,
      });
      assert.strictEqual(listAfter.status, 200);
      assert.deepStrictEqual(listAfter.json.map(a => a.id), [oldId, newId], '手动排序后必须严格保持用户拖拽顺序');
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
    // 精准清理本次测试数据，保持测试库干净
    if (createdArticleIds.length) {
      await pool.query(`DELETE FROM public.notifications WHERE target_kind = 'article' AND target_id = ANY($1::text[])`, [createdArticleIds.map(String)]).catch(() => {});
      await pool.query(`DELETE FROM public.articles WHERE id = ANY($1::int[])`, [createdArticleIds]).catch(() => {});
    }
    if (createdCategoryIds.length) {
      await pool.query(`DELETE FROM public.article_categories WHERE id = ANY($1::int[])`, [createdCategoryIds]).catch(() => {});
    }
    if (createdTrackers.instrumentIds.length) {
      await pool.query(`DELETE FROM core.company_instruments WHERE instrument_id = ANY($1::bigint[])`, [createdTrackers.instrumentIds]).catch(() => {});
      await pool.query(`DELETE FROM core.instruments WHERE instrument_id = ANY($1::bigint[])`, [createdTrackers.instrumentIds]).catch(() => {});
    }
    if (createdTrackers.companyIds.length) {
      await pool.query(`DELETE FROM core.companies WHERE company_id = ANY($1::bigint[])`, [createdTrackers.companyIds]).catch(() => {});
    }
    await pool.query(`DELETE FROM public.stock_watchlist WHERE username = $1`, [watcherName]).catch(() => {});
    await pool.query(
      `DELETE FROM public.user_api_tokens WHERE username = ANY($1::text[])`,
      [[writerName, otherWriterName, plainUserName, watcherName]],
    ).catch(() => {});
    await pool.query(
      `DELETE FROM public.knowledge_attachments WHERE uploader_username = ANY($1::text[])`,
      [[writerName, otherWriterName]],
    ).catch(() => {});
    await pool.query(
      `DELETE FROM public.auth_member_roles WHERE subject_id IN (SELECT subject_id FROM public.users WHERE username = ANY($1::text[]))`,
      [[writerName, otherWriterName, plainUserName, watcherName]],
    ).catch(() => {});
    await pool.query(
      `DELETE FROM public.users WHERE username = ANY($1::text[])`,
      [[writerName, otherWriterName, plainUserName, watcherName]],
    ).catch(() => {});
    try { fs.rmSync(TEMP_UPLOAD_DIR, { recursive: true, force: true }); } catch (_) {}
    await pool.end().catch(() => {});
  }

  const failed = results.filter(r => r[0] !== 'PASS');
  console.log(`\n总计 ${results.length} 项，通过 ${results.length - failed.length} 项，失败 ${failed.length} 项`);
  if (failed.length) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

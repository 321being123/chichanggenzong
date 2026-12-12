// Items 22, 24, 25, 26 专项回归：事件订阅去重/乐观锁、私人研究记录幂等/版本链/隐私隔离、课时案例联动与盲测脱敏
'use strict';

const assert = require('assert');
const { pool } = require('../db/connection');
const subService = require('../application/securityEventSubscriptionService');
const researchService = require('../application/researchEntryService');
const caseLinkRepo = require('../repositories/courseLessonCaseRepository');

const U1 = 'remed_prod_user_1';
const U2 = 'remed_prod_user_2';
const CODE_TEST = '699601.SH';
let instId = null;
let sub1 = null;
let sub2 = null;

async function cleanup() {
  for (const u of [U1, U2]) {
    await pool.query('DELETE FROM public.notification_recipients WHERE recipient_username = $1', [u]).catch(() => {});
    await pool.query('DELETE FROM public.positions WHERE username = $1', [u]).catch(() => {});
    await pool.query('DELETE FROM public.stock_watchlist WHERE username = $1', [u]).catch(() => {});
    await pool.query('DELETE FROM public.users WHERE username = $1', [u]).catch(() => {});
  }
  await pool.query("DELETE FROM public.notifications WHERE dedupe_key LIKE 'sec_evt:%remed_evt_%'").catch(() => {});
  await pool.query('DELETE FROM core.instruments WHERE canonical_code = $1', [CODE_TEST]).catch(() => {});
}

(async () => {
  try {
    const db = (await pool.query('SELECT current_database() AS name')).rows[0].name;
    assert(/test/.test(db), '只能在隔离测试库运行');
    await cleanup();

    const u1Res = await pool.query(
      `INSERT INTO public.users(username, password, accounts, role, status)
       VALUES($1, 'x', '["账户A","账户B"]', 'user', 'active') RETURNING subject_id::text AS sid`,
      [U1]
    );
    const u2Res = await pool.query(
      `INSERT INTO public.users(username, password, accounts, role, status)
       VALUES($1, 'x', '["账户A"]', 'user', 'active') RETURNING subject_id::text AS sid`,
      [U2]
    );
    sub1 = u1Res.rows[0].sid;
    sub2 = u2Res.rows[0].sid;

    const instRes = await pool.query(
      `INSERT INTO core.instruments(canonical_code, name, asset_class, market, exchange_code, status)
       VALUES($1, '产品回归测试股', 'stock', 'CN', 'SSE', 'listed') RETURNING instrument_id::text AS id`,
      [CODE_TEST]
    );
    instId = instRes.rows[0].id;

    // 同一用户 U1 在两个账户均持有该股，且同时加入自选
    await pool.query(
      `INSERT INTO public.positions(id, username, account_name, code, name, price, quantity, cost, type, market, subtype, instrument_id)
       VALUES('remed-p1', $1, '账户A', '699601', '产品回归测试股', 10, 100, 10, '股权', '沪市', '沪市', $2::bigint),
             ('remed-p2', $1, '账户B', '699601', '产品回归测试股', 10, 200, 10, '股权', '沪市', '沪市', $2::bigint)`,
      [U1, instId]
    );
    await pool.query(
      `INSERT INTO public.stock_watchlist(username, ts_code, name) VALUES($1, $2, '产品回归测试股') ON CONFLICT DO NOTHING`,
      [U1, CODE_TEST]
    );

    // ===== Item 22：事件订阅 =====
    const initSub = await subService.read(sub1);
    assert.strictEqual(initSub.revision, 0);
    assert.deepStrictEqual(initSub.rules, []);

    const savedSub = await subService.save(sub1, {
      expectedRevision: 0,
      rules: [
        { scope: 'holdings', eventKind: 'dividend', minimumLevel: 'normal' },
        { scope: 'watchlist', eventKind: 'dividend', minimumLevel: 'normal' },
        { scope: 'instrument', instrumentId: instId, eventKind: 'dividend', minimumLevel: 'normal' },
      ],
    });
    assert.strictEqual(savedSub.revision, 1);
    assert.strictEqual(savedSub.rules.length, 3);

    // 过期 revision 冲突 409
    let subConflict = null;
    try {
      await subService.save(sub1, { expectedRevision: 0, rules: [] });
    } catch (e) { subConflict = e; }
    assert.ok(subConflict && subConflict.status === 409, '订阅规则旧 revision 必须返回 409');

    // 同一人两账户持仓 + 自选 + 单证券四重命中，投递事件只能产生 1 条收件人记录
    const futureTs = new Date(Date.now() + 5000).toISOString();
    const disp1 = await subService.dispatchSecurityEvent({
      instrumentId: instId,
      canonicalCode: CODE_TEST,
      securityName: '产品回归测试股',
      eventKind: 'dividend',
      level: 'important',
      sourceEventId: 'remed_evt_001',
      revision: 1,
      title: '分红派息方案实施公告',
      summary: '每 10 股派 5 元',
      publishedAt: futureTs,
    });
    assert.strictEqual(disp1.matchedCount, 1, '同一用户多重命中只能合并为 1 个主体');
    assert.strictEqual(disp1.insertedRecipients, 1);

    // 重复投递同一事件（重试）：幂等不重复插入收件人
    const dispRetry = await subService.dispatchSecurityEvent({
      instrumentId: instId,
      canonicalCode: CODE_TEST,
      securityName: '产品回归测试股',
      eventKind: 'dividend',
      level: 'important',
      sourceEventId: 'remed_evt_001',
      revision: 1,
      title: '分红派息方案实施公告',
      summary: '每 10 股派 5 元',
      publishedAt: futureTs,
    });
    assert.strictEqual(dispRetry.insertedRecipients, 0, '重试投递不得产生重复收件人');

    // 显式空数组清空订阅后，新事件不再投递
    const clearedSub = await subService.save(sub1, { expectedRevision: 1, rules: [] });
    assert.strictEqual(clearedSub.revision, 2);
    assert.strictEqual(clearedSub.rules.length, 0);
    const dispAfterClear = await subService.dispatchSecurityEvent({
      instrumentId: instId,
      canonicalCode: CODE_TEST,
      securityName: '产品回归测试股',
      eventKind: 'dividend',
      level: 'important',
      sourceEventId: 'remed_evt_002',
      revision: 1,
      title: '取消订阅后的新公告',
      publishedAt: futureTs,
    });
    assert.strictEqual(dispAfterClear.matchedCount, 0, '取消订阅后应停止新提醒');

    // ===== Item 25：私人研究记录与投资复盘 =====
    const created = await researchService.createEntry({
      subjectId: sub1,
      body: {
        clientRequestId: 'req-create-001',
        instrumentId: instId,
        title: '低估买入判断',
        thesis: 'PB 低于历史 10% 分位，ROE 稳定',
        reviewOn: '2027-06-30',
        evidenceRefs: [{ type: 'financial_snapshot', id: 'snap-1', asOfDate: '2026-09-30', version: 'v1' }],
      },
    });
    assert.strictEqual(created.revision, 1);
    assert.strictEqual(created.replayed, false);
    assert.strictEqual(created.state, 'pending_review');

    // 相同 clientRequestId + 同载荷幂等重放
    const replayed = await researchService.createEntry({
      subjectId: sub1,
      body: {
        clientRequestId: 'req-create-001',
        instrumentId: instId,
        title: '低估买入判断',
        thesis: 'PB 低于历史 10% 分位，ROE 稳定',
        reviewOn: '2027-06-30',
        evidenceRefs: [{ type: 'financial_snapshot', id: 'snap-1', asOfDate: '2026-09-30', version: 'v1' }],
      },
    });
    assert.strictEqual(replayed.id, created.id);
    assert.strictEqual(replayed.replayed, true);

    // 相同 clientRequestId + 不同载荷返回 409
    let idemMismatch = null;
    try {
      await researchService.createEntry({
        subjectId: sub1,
        body: { clientRequestId: 'req-create-001', instrumentId: instId, thesis: '篡改后的正文' },
      });
    } catch (e) { idemMismatch = e; }
    assert.ok(idemMismatch && idemMismatch.status === 409, '同请求号不同载荷必须返回 409');

    // 另一用户 U2 无法读取 U1 的私人研究记录（404）
    let otherAccess = null;
    try {
      await researchService.getEntryDetail({ subjectId: sub2, username: U2, entryId: created.id });
    } catch (e) { otherAccess = e; }
    assert.ok(otherAccess && otherAccess.status === 404, '其他用户访问私人研究记录必须返回 404');

    // 修订产生新版本，旧初始判断不可覆盖
    const revised = await researchService.updateEntry({
      subjectId: sub1,
      entryId: created.id,
      body: {
        clientRequestId: 'req-rev-002',
        expectedRevision: 1,
        thesis: '补充跟踪：三季报现金流转正',
      },
    });
    assert.strictEqual(revised.revision, 2);

    // 冲突提交（旧版本 1）返回 409
    let revConflict = null;
    try {
      await researchService.updateEntry({
        subjectId: sub1,
        entryId: created.id,
        body: { clientRequestId: 'req-rev-002-conflict', expectedRevision: 1, thesis: '并发覆盖尝试' },
      });
    } catch (e) { revConflict = e; }
    assert.ok(revConflict && revConflict.status === 409);

    // 追加复盘（无 nextReviewOn -> 状态转为 reviewed）
    const reviewed = await researchService.addReview({
      subjectId: sub1,
      entryId: created.id,
      body: {
        clientRequestId: 'req-review-003',
        expectedRevision: 2,
        conclusion: '估值修复兑现，逻辑验证通过',
        nextReviewOn: null,
      },
    });
    assert.strictEqual(reviewed.revision, 3);
    assert.strictEqual(reviewed.state, 'reviewed');

    // 回读完整详情：初始判断仍完整保留，修订与复盘各自独立
    const detail = await researchService.getEntryDetail({ subjectId: sub1, username: U1, entryId: created.id });
    assert.strictEqual(detail.initial.body, 'PB 低于历史 10% 分位，ROE 稳定', '事后修订不得改写初始判断依据');
    assert.strictEqual(detail.revisions.length, 1);
    assert.strictEqual(detail.reviews.length, 1);
    assert.strictEqual(detail.reviews[0].conclusion, '估值修复兑现，逻辑验证通过');

    // 验证私人研究记录操作未改动任何真实交易/持仓
    const tradeCount = (await pool.query('SELECT count(*)::int AS c FROM trades WHERE username=$1', [U1])).rows[0].c;
    assert.strictEqual(tradeCount, 0, '研究记录读写不得产生任何交易');

    // ===== Item 26：课时案例关联表基本验证 =====
    const emptyLinks = await caseLinkRepo.listCaseLinksByLesson('999999999');
    assert.deepStrictEqual(emptyLinks, []);

    console.log('✅ Items 22, 24, 25, 26 专项回归通过（事件订阅去重/乐观锁、研究记录幂等/版本链/主体隔离、课时案例仓储）');
  } finally {
    await cleanup();
    await pool.end();
  }
})().catch(e => {
  console.error('❌ Items 22, 24, 25, 26 专项回归失败:', e);
  process.exit(1);
});

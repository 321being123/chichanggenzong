// 证券分析全景联动、文章关联与通知偏好扩展集成测试（真库隔离）
// 覆盖：
// 1. 迁移 213 幂等（可重跑）
// 2. 六项提醒设置读写、旧四项入参向后兼容、乐观锁 409、删号级联与同名重注册默认恢复
// 3. 套利导航小红点关闭后 /api/arbitrage/unread-count 与 getArbitrageBadgeState 短路返回 0 + badgeEnabled:false，
//    但列表 is_new 与 markArbitrageSeen 照常工作
// 4. 文章关联证券/套利同事务写入、关注标的新文章通知（持仓/自选/同公司转债/排除作者/偏好关闭跳过/去重/撤回与删除同事务失效）
// 5. 证券全景聚合 GET /api/security-hub/:code/context（A+H 溢价、同公司多转债、目标股 vs 合并方套利角色、本人持仓隔离 vs 游客）
'use strict';

const assert = require('assert');
const { pool, runMigrations } = require('../db');
const { migration213SecurityHubArticlesPreferences } = require('../db/migrations/era18SecurityHub');
const prefs = require('../services/notificationPreferenceService');
const notifService = require('../services/notificationService');
const commentService = require('../services/commentService');
const arbService = require('../services/arbitrageService');
const hubService = require('../services/securityHubService');
const knowledgeRepo = require('../repositories/knowledgeRepository');
const { subjectIdOf } = require('./helpers/session-subject');

async function run() {
  await runMigrations();
  // 1) 迁移 213 幂等重跑
  await migration213SecurityHubArticlesPreferences(pool);

  const tag = 'hubt' + Date.now().toString(36);
  const uAuthor = tag + '_author';
  const uStockHolder = tag + '_holder';
  const uBondWatcher = tag + '_bwatch';
  const uMuted = tag + '_muted';
  const uRecreate = tag + '_recreate';
  const users = [uAuthor, uStockHolder, uBondWatcher, uMuted, uRecreate];

  const suffix3 = String(100 + Math.floor(Math.random() * 899));
  const aCode = '609' + suffix3 + '.SH';
  const hkCode = '98' + suffix3 + '.HK';
  const bondCode = '113' + suffix3 + '.SH';
  const acqCode = '608' + suffix3 + '.SH';

  let companyId = null;
  let aInstId = null;
  let hkInstId = null;
  let bondInstId = null;
  let acqInstId = null;
  let caseId = null;
  const createdArticleIds = [];

  try {
    // 准备测试账号
    await pool.query(
      `INSERT INTO public.users (username, password, nickname, role, status, knowledge_enabled)
       VALUES ($1,'x','作者甲','user','active',true),
              ($2,'x','持仓乙','user','active',false),
              ($3,'x','转债丙','user','active',false),
              ($4,'x','静音丁','user','active',false),
              ($5,'x','重注册戊','user','active',false)`,
      users,
    );
    const subjAuthor = await subjectIdOf(uAuthor, pool);
    const subjHolder = await subjectIdOf(uStockHolder, pool);
    const subjBondW = await subjectIdOf(uBondWatcher, pool);
    const subjMuted = await subjectIdOf(uMuted, pool);
    const subjRecreate1 = await subjectIdOf(uRecreate, pool);

    // 2) 六项提醒设置 + 旧四项兼容 + 删号重注册恢复默认
    const defPref = await prefs.read(subjMuted);
    assert.strictEqual(defPref.watchedSecurityArticle, true);
    assert.strictEqual(defPref.arbitrageUnreadBadge, true);
    assert.strictEqual(defPref.version, 0);

    const savedMuted = await prefs.save(subjMuted, {
      version: 0,
      articleComment: true,
      commentReply: true,
      commentMention: true,
      feedbackImplemented: true,
      watchedSecurityArticle: false,
      arbitrageUnreadBadge: false,
    });
    assert.strictEqual(savedMuted.watchedSecurityArticle, false);
    assert.strictEqual(savedMuted.arbitrageUnreadBadge, false);
    assert.strictEqual(savedMuted.version, 1);

    // 旧客户端只传 4 项时，保留新两项现有值
    const savedCompat = await prefs.save(subjMuted, {
      version: 1,
      articleComment: false,
      commentReply: true,
      commentMention: true,
      feedbackImplemented: true,
    });
    assert.strictEqual(savedCompat.articleComment, false);
    assert.strictEqual(savedCompat.watchedSecurityArticle, false, '旧 4 项更新不得覆盖 watchedSecurityArticle');
    assert.strictEqual(savedCompat.arbitrageUnreadBadge, false, '旧 4 项更新不得覆盖 arbitrageUnreadBadge');
    assert.strictEqual(savedCompat.version, 2);

    // 删号级联 + 同名重注册恢复默认 true
    await prefs.save(subjRecreate1, {
      version: 0, articleComment: true, commentReply: true, commentMention: true,
      feedbackImplemented: true, watchedSecurityArticle: false, arbitrageUnreadBadge: false,
    });
    await pool.query('DELETE FROM public.users WHERE username=$1', [uRecreate]);
    await pool.query(
      `INSERT INTO public.users (username, password, nickname, role, status) VALUES ($1,'x','重注册戊2','user','active')`,
      [uRecreate],
    );
    const subjRecreate2 = await subjectIdOf(uRecreate, pool);
    assert.notStrictEqual(subjRecreate1, subjRecreate2);
    const afterRecreate = await prefs.read(subjRecreate2);
    assert.strictEqual(afterRecreate.arbitrageUnreadBadge, true, '同名重注册不得继承旧号关闭的套利红点');
    assert.strictEqual(afterRecreate.watchedSecurityArticle, true);

    // 准备同公司 A+H+转债 + 套利案件
    const srcRow = (await pool.query('SELECT source_id FROM ops.data_sources ORDER BY source_id LIMIT 1')).rows[0];
    const sourceId = srcRow.source_id;

    companyId = (await pool.query(
      `INSERT INTO core.companies (legal_name, short_name, country_code) VALUES ($1, $2, 'CN') RETURNING company_id`,
      ['测试全景公司_' + tag, '全景测试'],
    )).rows[0].company_id;

    aInstId = (await pool.query(
      `INSERT INTO core.instruments (canonical_code, name, asset_class, market, exchange_code, currency_code, status)
       VALUES ($1, '全景A股', 'stock', 'CN', 'SSE', 'CNY', 'listed') RETURNING instrument_id`,
      [aCode],
    )).rows[0].instrument_id;
    hkInstId = (await pool.query(
      `INSERT INTO core.instruments (canonical_code, name, asset_class, market, exchange_code, currency_code, status)
       VALUES ($1, '全景H股', 'stock', 'HK', 'HKEX', 'HKD', 'listed') RETURNING instrument_id`,
      [hkCode],
    )).rows[0].instrument_id;
    bondInstId = (await pool.query(
      `INSERT INTO core.instruments (canonical_code, name, asset_class, market, exchange_code, currency_code, status)
       VALUES ($1, '全景转债', 'convertible_bond', 'CN', 'SSE', 'CNY', 'listed') RETURNING instrument_id`,
      [bondCode],
    )).rows[0].instrument_id;
    acqInstId = (await pool.query(
      `INSERT INTO core.instruments (canonical_code, name, asset_class, market, exchange_code, currency_code, status)
       VALUES ($1, '合并方A股', 'stock', 'CN', 'SSE', 'CNY', 'listed') RETURNING instrument_id`,
      [acqCode],
    )).rows[0].instrument_id;

    await pool.query(
      `INSERT INTO core.company_instruments (company_id, instrument_id, relation_type) VALUES ($1,$2,'issued_by'),($1,$3,'issued_by')`,
      [companyId, aInstId, hkInstId],
    );
    await pool.query(
      `INSERT INTO fundamental.convertible_bond_profiles (instrument_id, stock_instrument_id, bond_short_name, remain_size, current_conv_price, maturity_date)
       VALUES ($1, $2, '全景转债', 12.5, 10.0, '2030-06-01')`,
      [bondInstId, aInstId],
    );
    await pool.query(
      `INSERT INTO market.daily_bars (instrument_id, trade_date, source_id, close)
       VALUES ($1, '2026-11-25', $4, 11.0), ($2, '2026-11-25', $4, 10.0), ($3, '2026-11-25', $4, 20.0)
       ON CONFLICT DO NOTHING`,
      [aInstId, hkInstId, acqInstId, sourceId],
    );
    await pool.query(
      `INSERT INTO market.convertible_bond_daily_metrics (instrument_id, trade_date, source_id, close, conversion_value, conversion_premium_pct)
       VALUES ($1, '2026-11-25', $2, 118.5, 110.0, 0.0773)
       ON CONFLICT DO NOTHING`,
      [bondInstId, sourceId],
    );
    await pool.query(
      `INSERT INTO market.fx_rates (base_currency, quote_currency, rate_date, source_id, rate)
       VALUES ('HKD', 'CNY', '2026-11-25', $1, 0.92)
       ON CONFLICT DO NOTHING`,
      [sourceId],
    );

    caseId = (await pool.query(
      `INSERT INTO event.arbitrage_cases
         (market, strategy_type, source_id, source_key, target_instrument_id, reference_instrument_id,
          event_status, review_status, swap_ratio, cash_choice_price, announced_at)
       VALUES ('CN', 'a_share_swap', $1, $2, $3, $4, 'in_progress', 'approved', 0.65, 12.1, '2026-11-20')
       RETURNING case_id`,
      [sourceId, 'hub_test_' + tag, aInstId, acqInstId],
    )).rows[0].case_id;

    // 3) 套利小红点关闭短路 + 页内 is_new / markArbitrageSeen 保留
    const badgeOff = await arbService.getArbitrageBadgeState(uMuted);
    assert.strictEqual(badgeOff.badgeEnabled, false, '关闭红点后 badgeEnabled 应为 false');
    assert.strictEqual(badgeOff.unreadCount, 0, '关闭红点后 unreadCount 应短路返回 0');
    const badgeOn = await arbService.getArbitrageBadgeState(uStockHolder);
    assert.strictEqual(badgeOn.badgeEnabled, true);
    assert.ok(badgeOn.unreadCount >= 1, '开启红点的用户应看到新增测试套利案件');

    const markedOk = await arbService.markArbitrageSeen(uMuted, caseId);
    assert.strictEqual(markedOk, true, '关闭红点后仍应允许在套利页内标记已看');

    // 4) 持仓与自选设置 + 关注标的新文章通知全链路
    await pool.query(
      `INSERT INTO public.positions (id, username, account_name, code, name, quantity, cost, price)
       VALUES ($1, $2, '默认账户', $3, '全景A股', 1000, 10.5, 11.0),
              ($4, $5, '默认账户', $3, '全景A股', 500, 10.2, 11.0)`,
      ['p1_' + tag, uStockHolder, aCode.split('.')[0], 'p2_' + tag, uMuted],
    );
    await pool.query(
      `INSERT INTO public.stock_watchlist (username, ts_code, name)
       VALUES ($1, $2, '全景转债'), ($3, $4, '全景A股')`,
      [uBondWatcher, bondCode, uAuthor, aCode],
    );

    // 作者发布关联「全景转债」的文章 → 持仓同公司 A 股的 uStockHolder、自选转债的 uBondWatcher 均应收到通知；
    // 作者本人 uAuthor 与关闭开关的 uMuted 不应收到！
    const createdArt = await commentService.createArticle({
      title: '全景转债与合并套利深度研究_' + tag,
      content: '正文内容测试',
      htmlContent: null,
      summary: '正文摘要',
      categoryId: null,
      status: 'published',
      shareToken: 'tok_' + tag,
      authorUsername: uAuthor,
      entityLinks: [
        { entity_type: 'instrument', code: bondCode },
        { entity_type: 'arbitrage_case', case_id: String(caseId) },
      ],
    });
    createdArticleIds.push(createdArt.id);
    assert.strictEqual(createdArt.notified, 2, '应恰好通知 2 位关注者（持仓A股 + 自选转债）');

    const holderInbox = await notifService.listInbox(uStockHolder, { category: 'article' }, subjHolder);
    assert.strictEqual(holderInbox.items.length, 1);
    assert.strictEqual(holderInbox.items[0].type, 'article');
    assert.strictEqual(holderInbox.items[0].target.kind, 'article');
    assert.strictEqual(holderInbox.items[0].target.articleId, String(createdArt.id));

    const bondWInbox = await notifService.listInbox(uBondWatcher, { category: 'article' }, subjBondW);
    assert.strictEqual(bondWInbox.items.length, 1);

    const authorInbox = await notifService.listInbox(uAuthor, { category: 'article' }, subjAuthor);
    assert.strictEqual(authorInbox.items.length, 0, '作者本人不收通知');

    const mutedInbox = await notifService.listInbox(uMuted, { category: 'article' }, subjMuted);
    assert.strictEqual(mutedInbox.items.length, 0, '关闭关注标的新文章提醒的用户不收通知');

    // 5) 证券全景聚合：A 股视图、合并方视图、游客隔离
    const hubA = await hubService.getSecurityHubContext(aCode, { username: uStockHolder });
    assert.strictEqual(hubA.found, true);
    assert.strictEqual(hubA.companySecurities.length, 3, '同公司应聚合 A+H+转债 3 只证券');
    assert.ok(hubA.ahPremiumPct != null, 'A+H 有收盘价与汇率时应计算 A/H 溢价率');
    assert.strictEqual(hubA.relatedBonds.length, 1);
    assert.strictEqual(hubA.relatedBonds[0].bond_code, bondCode);
    assert.strictEqual(hubA.relatedArbitrageCases.length, 1);
    assert.strictEqual(hubA.relatedArbitrageCases[0].role, 'target');
    assert.strictEqual(hubA.relatedArticles.length, 1);
    assert.strictEqual(hubA.userContext.positions.totalQuantity, 1000);

    const hubAcq = await hubService.getSecurityHubContext(acqCode, null);
    assert.strictEqual(hubAcq.relatedArbitrageCases.length, 1);
    assert.strictEqual(hubAcq.relatedArbitrageCases[0].role, 'acquirer_reference', '合并方应标记为 acquirer_reference');
    assert.strictEqual(hubAcq.userContext, null, '游客不返回个人持仓');

    // 6) 撤回文章：同事务失效关注标的新文章通知，正文与跳转隐藏；重新发布不重复生成
    await commentService.unpublishArticle(createdArt.id);
    const holderAfterUnpub = await notifService.listInbox(uStockHolder, { category: 'article' }, subjHolder);
    assert.strictEqual(holderAfterUnpub.items[0].invalidated, true);
    assert.strictEqual(holderAfterUnpub.items[0].unavailable, true);
    assert.strictEqual(holderAfterUnpub.items[0].body, '');
    assert.strictEqual(holderAfterUnpub.items[0].target.kind, 'none');

    const repub = await commentService.publishArticle({ token: 'tok_' + tag, id: createdArt.id });
    assert.strictEqual(repub.notified, 0, '撤回后再发布因去重键不重复生成通知');

    // 验证文章按实体筛选
    const filteredIds = await knowledgeRepo.listArticleIdsByEntity({ instrumentCode: aCode });
    assert.ok(filteredIds.includes(createdArt.id), '按同公司 A 股筛选应命中绑定转债的文章');

    console.log('PASS security-hub-integration.test.js');
  } finally {
    for (const id of createdArticleIds) {
      await pool.query('DELETE FROM public.notifications WHERE target_kind=$1 AND target_id=$2', ['article', String(id)]).catch(() => {});
      await pool.query('DELETE FROM public.articles WHERE id=$1', [id]).catch(() => {});
    }
    if (caseId) await pool.query('DELETE FROM event.arbitrage_cases WHERE case_id=$1', [caseId]).catch(() => {});
    if (bondInstId) await pool.query('DELETE FROM fundamental.convertible_bond_profiles WHERE instrument_id=$1', [bondInstId]).catch(() => {});
    const instIds = [aInstId, hkInstId, bondInstId, acqInstId].filter(Boolean);
    if (instIds.length) {
      await pool.query('DELETE FROM market.convertible_bond_daily_metrics WHERE instrument_id=ANY($1::bigint[])', [instIds]).catch(() => {});
      await pool.query('DELETE FROM market.daily_bars WHERE instrument_id=ANY($1::bigint[])', [instIds]).catch(() => {});
      await pool.query('DELETE FROM core.company_instruments WHERE instrument_id=ANY($1::bigint[])', [instIds]).catch(() => {});
      await pool.query('DELETE FROM core.instruments WHERE instrument_id=ANY($1::bigint[])', [instIds]).catch(() => {});
    }
    if (companyId) await pool.query('DELETE FROM core.companies WHERE company_id=$1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM public.positions WHERE username=ANY($1::text[])', [users]).catch(() => {});
    await pool.query('DELETE FROM public.stock_watchlist WHERE username=ANY($1::text[])', [users]).catch(() => {});
    await pool.query('DELETE FROM public.users WHERE username=ANY($1::text[])', [users]).catch(() => {});
    await pool.end();
  }
}

run().catch(e => {
  console.error('FAIL security-hub-integration.test.js:', e);
  process.exit(1);
});

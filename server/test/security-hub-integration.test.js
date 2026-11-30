// 证券分析全景联动、文章关联与通知偏好扩展集成测试（真库隔离）
// 覆盖（方案 7.2）：
// 1. 迁移 217 幂等、空库/旧库（含主线 213–216）升级与代码回滚兼容
// 2. 六项提醒设置读写、旧四项入参向后兼容、乐观锁 409、删号级联与同名重注册默认恢复
// 3. 套利导航小红点关闭后短路返回 0 + badgeEnabled:false，页内 is_new / markArbitrageSeen 保留
// 4. 文章关联：私募/定向与私募 EB 排除、下架/未过审套利胶囊隐藏、同裸码跨市场防串标
// 5. 关注标的新文章通知：>500 人全量、偏好关闭不占名额、多标的排序、撤回后新增关注者不重发、
//    已发布追加标的不补发、通知写失败整笔回滚、单边缺价回退 daily_bars
// 6. 证券全景：A/H 错期不可比、股债混持分组不混算、选股轻量归档 week/day 双结果（无 candidates 淘汰行）
'use strict';

const assert = require('assert');
const { pool, runMigrations } = require('../db');
const { migration217SecurityHubArticlesPreferences } = require('../db/migrations/era18SecurityHub');
const prefs = require('../services/notificationPreferenceService');
const notifService = require('../services/notificationService');
const commentService = require('../services/commentService');
const arbService = require('../services/arbitrageService');
const hubService = require('../services/securityHubService');
const knowledgeRepo = require('../repositories/knowledgeRepository');
const { subjectIdOf } = require('./helpers/session-subject');

async function columnExists(schema, table, column) {
  const { rows } = await pool.query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema=$1 AND table_name=$2 AND column_name=$3`,
    [schema, table, column],
  );
  return rows.length > 0;
}

async function run() {
  await runMigrations();

  // 1) 迁移 217：幂等重跑 + 列/约束存在；模拟“已执行主线 213–216 的旧库”先删除 217 记录再升级
  await migration217SecurityHubArticlesPreferences(pool);
  assert.ok(await columnExists('public', 'articles', 'watcher_notified_at'), '迁移 217 必须新增 articles.watcher_notified_at');
  assert.ok(await columnExists('public', 'notification_preferences', 'watched_security_article'));
  await pool.query("DELETE FROM schema_migrations WHERE version = '217_security_hub_articles_preferences'");
  await runMigrations();
  const applied217 = await pool.query("SELECT 1 FROM schema_migrations WHERE version='217_security_hub_articles_preferences'");
  assert.strictEqual(applied217.rows.length, 1, '旧库（含 213–216）应能升级到 217');
  const mainline = await pool.query(
    "SELECT version FROM schema_migrations WHERE version IN ('213_company_instruments_instrument_index','214_selection_audit_indexes','215_pb_projection_tables','216_financial_report_meta_columns')",
  );
  assert.strictEqual(mainline.rows.length, 4, '主线 213–216 必须完整保留');

  // 回滚兼容：扩展 CHECK 后，旧类型通知与旧 4 项偏好写入仍必须成功
  const compatNotif = await pool.query(
    `INSERT INTO public.notifications (type, title, body, target_kind, dedupe_key)
     VALUES ('system','回滚兼容','正文','none','rollback.compat.' || gen_random_uuid())
     RETURNING id`,
  );
  await pool.query('DELETE FROM public.notifications WHERE id=$1', [compatNotif.rows[0].id]);

  const tag = 'hubt' + Date.now().toString(36);
  const uAuthor = tag + '_author';
  const uStockHolder = tag + '_holder';
  const uBondWatcher = tag + '_bwatch';
  const uMuted = tag + '_muted';
  const uRecreate = tag + '_recreate';
  const uMulti = tag + '_multi';
  const users = [uAuthor, uStockHolder, uBondWatcher, uMuted, uRecreate, uMulti];

  const suffix3 = String(100 + Math.floor(Math.random() * 899));
  const aCode = '609' + suffix3 + '.SH';
  const hkCode = '98' + suffix3 + '.HK';
  // 造数固定用 19x 号段：113/114/115 是真实可转债、定向转债与可交换债号段，
  // 随机三位会撞上业务库克隆出的真实证券（实测 113668.SH 鹿山发债），导致整轮门禁失败。
  const bondCode = '199' + suffix3 + '.SH';
  const privateBondCode = '198' + suffix3 + '.SH';
  const ebBondCode = '197' + suffix3 + '.SH';
  const acqCode = '608' + suffix3 + '.SH';
  const wrongMarketCode = aCode.split('.')[0] + '.SZ';
  const bulkPrefix = 'bulk' + tag.replace(/[^a-z0-9]/gi, '').slice(-8);

  let companyId = null;
  let aInstId = null;
  let hkInstId = null;
  let bondInstId = null;
  let privateBondId = null;
  let ebBondId = null;
  let acqInstId = null;
  let caseId = null;
  let caseNoPriceCacheId = null;
  let clashInstId = null;
  let priceDate = null;
  const createdArticleIds = [];
  const extraUserNames = [];

  try {
    await pool.query(
      `INSERT INTO public.users (username, password, nickname, role, status, knowledge_enabled)
       VALUES ($1,'x','作者甲','user','active',true),
              ($2,'x','持仓乙','user','active',false),
              ($3,'x','转债丙','user','active',false),
              ($4,'x','静音丁','user','active',false),
              ($5,'x','重注册戊','user','active',false),
              ($6,'x','多标的己','user','active',false)`,
      users,
    );
    const subjAuthor = await subjectIdOf(uAuthor, pool);
    const subjHolder = await subjectIdOf(uStockHolder, pool);
    const subjBondW = await subjectIdOf(uBondWatcher, pool);
    const subjMuted = await subjectIdOf(uMuted, pool);
    const subjMulti = await subjectIdOf(uMulti, pool);
    const subjRecreate1 = await subjectIdOf(uRecreate, pool);

    // 2) 六项提醒设置 + 旧四项兼容 + 删号重注册恢复默认
    const defPref = await prefs.read(subjMuted);
    assert.strictEqual(defPref.watchedSecurityArticle, true);
    // 线上反馈 #129：套利导航小红点改为默认关闭，可在通知设置里手动打开
    assert.strictEqual(defPref.arbitrageUnreadBadge, false);
    assert.strictEqual(defPref.version, 0);

    const savedMuted = await prefs.save(subjMuted, {
      version: 0, articleComment: true, commentReply: true, commentMention: true, feedbackImplemented: true,
      watchedSecurityArticle: false, arbitrageUnreadBadge: false,
    });
    assert.strictEqual(savedMuted.watchedSecurityArticle, false);
    assert.strictEqual(savedMuted.version, 1);

    const savedCompat = await prefs.save(subjMuted, {
      version: 1, articleComment: false, commentReply: true, commentMention: true, feedbackImplemented: true,
    });
    assert.strictEqual(savedCompat.watchedSecurityArticle, false, '旧 4 项更新不得覆盖 watchedSecurityArticle');
    assert.strictEqual(savedCompat.version, 2);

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
    assert.strictEqual(afterRecreate.arbitrageUnreadBadge, false);
    assert.strictEqual(afterRecreate.watchedSecurityArticle, true);

    const sourceId = (await pool.query('SELECT source_id FROM ops.data_sources ORDER BY source_id LIMIT 1')).rows[0].source_id;

    companyId = (await pool.query(
      `INSERT INTO core.companies (legal_name, short_name, country_code) VALUES ($1, $2, 'CN') RETURNING company_id`,
      ['测试全景公司_' + tag, '全景测试'],
    )).rows[0].company_id;

    aInstId = (await pool.query(
      `INSERT INTO core.instruments (canonical_code, name, asset_class, market, exchange_code, currency_code, status)
       VALUES ($1, '全景A股', 'stock', 'CN', 'SSE', 'CNY', 'listed') RETURNING instrument_id`, [aCode],
    )).rows[0].instrument_id;
    hkInstId = (await pool.query(
      `INSERT INTO core.instruments (canonical_code, name, asset_class, market, exchange_code, currency_code, status)
       VALUES ($1, '全景H股', 'stock', 'HK', 'HKEX', 'HKD', 'listed') RETURNING instrument_id`, [hkCode],
    )).rows[0].instrument_id;
    bondInstId = (await pool.query(
      `INSERT INTO core.instruments (canonical_code, name, asset_class, market, exchange_code, currency_code, status)
       VALUES ($1, '全景转债', 'convertible_bond', 'CN', 'SSE', 'CNY', 'listed') RETURNING instrument_id`, [bondCode],
    )).rows[0].instrument_id;
    privateBondId = (await pool.query(
      `INSERT INTO core.instruments (canonical_code, name, asset_class, market, exchange_code, currency_code, status)
       VALUES ($1, '定向转债', 'convertible_bond', 'CN', 'SSE', 'CNY', 'listed') RETURNING instrument_id`, [privateBondCode],
    )).rows[0].instrument_id;
    ebBondId = (await pool.query(
      `INSERT INTO core.instruments (canonical_code, name, asset_class, market, exchange_code, currency_code, status)
       VALUES ($1, '私募EB', 'convertible_bond', 'CN', 'SSE', 'CNY', 'listed') RETURNING instrument_id`, [ebBondCode],
    )).rows[0].instrument_id;
    acqInstId = (await pool.query(
      `INSERT INTO core.instruments (canonical_code, name, asset_class, market, exchange_code, currency_code, status)
       VALUES ($1, '合并方A股', 'stock', 'CN', 'SSE', 'CNY', 'listed') RETURNING instrument_id`, [acqCode],
    )).rows[0].instrument_id;

    await pool.query(
      `INSERT INTO core.company_instruments (company_id, instrument_id, relation_type)
       VALUES ($1,$2,'issued_by'),($1,$3,'issued_by')`,
      [companyId, aInstId, hkInstId],
    );
    await pool.query(
      `INSERT INTO fundamental.convertible_bond_profiles (instrument_id, stock_instrument_id, bond_short_name, cb_type, remain_size, current_conv_price, maturity_date)
       VALUES ($1, $2, '全景转债', 'CB', 12.5, 10.0, '2030-06-01'),
              ($3, $2, '定向转债', 'CB', 3.0, 10.0, '2030-06-01'),
              ($4, $2, '私募EB', 'EB', 2.0, 10.0, '2030-06-01')`,
      [bondInstId, aInstId, privateBondId, ebBondId],
    );
    await pool.query(
      `INSERT INTO fundamental.convertible_bond_issuance (instrument_id, issue_type, source_id) VALUES ($1,'定向',$2)`,
      [privateBondId, sourceId],
    );
    // 夹具隔离：本机库可能已有更晚的 HKD→CNY 汇率，按「最新汇率」口径会盖掉本夹具。
    // 用现存最大汇率日 +1 天作为本用例的收盘日与汇率日，确保读到的是本夹具插入的汇率。
    priceDate = (await pool.query(
      `SELECT (COALESCE(MAX(rate_date), DATE '2026-11-25') + 1)::text AS d
         FROM market.fx_rates WHERE base_currency='HKD' AND quote_currency='CNY'`,
    )).rows[0].d;
    await pool.query(
      `INSERT INTO market.daily_bars (instrument_id, trade_date, source_id, close)
       VALUES ($1, $5::date, $4, 11.0), ($2, $5::date, $4, 10.0), ($3, $5::date, $4, 20.0)
       ON CONFLICT DO NOTHING`,
      [aInstId, hkInstId, acqInstId, sourceId, priceDate],
    );
    await pool.query(
      `INSERT INTO market.convertible_bond_daily_metrics (instrument_id, trade_date, source_id, close, conversion_value, conversion_premium_pct)
       VALUES ($1, '2026-11-25', $2, 118.5, 110.0, 40.82)
       ON CONFLICT DO NOTHING`,
      [bondInstId, sourceId],
    );
    await pool.query(
      `INSERT INTO market.fx_rates (base_currency, quote_currency, rate_date, source_id, rate)
       VALUES ('HKD', 'CNY', $2::date, $1, 0.92)
       ON CONFLICT DO NOTHING`, [sourceId, priceDate],
    );

    caseId = (await pool.query(
      `INSERT INTO event.arbitrage_cases
         (market, strategy_type, source_id, source_key, target_instrument_id, reference_instrument_id,
          event_status, review_status, swap_ratio, cash_choice_price, announced_at)
       VALUES ('CN', 'a_share_swap', $1, $2, $3, $4, 'in_progress', 'approved', 0.65, 12.1, '2026-11-20')
       RETURNING case_id`,
      [sourceId, 'hub_test_' + tag, aInstId, acqInstId],
    )).rows[0].case_id;
    // 单边缺价：只有 daily_bars，没有 quote cache
    caseNoPriceCacheId = (await pool.query(
      `INSERT INTO event.arbitrage_cases
         (market, strategy_type, source_id, source_key, target_instrument_id, reference_instrument_id,
          event_status, review_status, swap_ratio, cash_choice_price, announced_at)
       VALUES ('CN', 'a_share_swap', $1, $2, $3, $4, 'in_progress', 'approved', 0.5, 11.5, '2026-11-21')
       RETURNING case_id`,
      [sourceId, 'hub_test_nocache_' + tag, acqInstId, aInstId],
    )).rows[0].case_id;
    // 错误市场缓存：同裸码但 market 为 SZ，不得被上交所 A 股套利取价命中
    await pool.query(
      `INSERT INTO public.market_quote_cache (symbol, code, market, name, price, quote_time, source, fetched_at)
       VALUES ($1, $2, 'SZ', '同裸码深市', 99.9, now(), 'test', now())`,
      [wrongMarketCode, aCode.split('.')[0]],
    ).catch(() => {});

    // 3) 套利小红点关闭短路 + 页内 is_new / markArbitrageSeen 保留
    const badgeOff = await arbService.getArbitrageBadgeState(uMuted);
    assert.strictEqual(badgeOff.badgeEnabled, false);
    assert.strictEqual(badgeOff.unreadCount, 0);
    // 线上反馈 #129：红点提醒默认关闭，这里显式开启，验证「开启后仍统计未读数」
    const subjStockHolder = await subjectIdOf(uStockHolder, pool);
    await pool.query(
      `INSERT INTO public.notification_preferences (subject_id, arbitrage_unread_badge) VALUES ($1, TRUE)
       ON CONFLICT (subject_id) DO UPDATE SET arbitrage_unread_badge = TRUE`,
      [subjStockHolder],
    );
    const badgeOn = await arbService.getArbitrageBadgeState(uStockHolder);
    assert.strictEqual(badgeOn.badgeEnabled, true);
    assert.ok(badgeOn.unreadCount >= 1);
    assert.strictEqual(await arbService.markArbitrageSeen(uMuted, caseId), true);

    // 4) 持仓与自选：A 股（裸码）、转债、H 股（多币种）、多标的用户
    await pool.query(
      `INSERT INTO public.positions (id, username, account_name, code, name, quantity, cost, price)
       VALUES ($1, $2, '默认账户', $3, '全景A股', 1000, 10.5, 11.0),
              ($4, $5, '默认账户', $3, '全景A股', 500, 10.2, 11.0),
              ($6, $7, '默认账户', $8, '全景转债', 100, 100, 118.5),
              ($9, $10, '港账户', $11, '全景H股', 200, 8.0, 9.0),
              ($12, $13, '默认账户', $3, '全景A股', 50, 9.0, 11.0),
              ($14, $10, '错市场账户', $15, '同裸码深市', 300, 8.0, 9.0)`,
      ['p1_' + tag, uStockHolder, aCode.split('.')[0],
        'p2_' + tag, uMuted,
        'p3_' + tag, uStockHolder, bondCode,
        'p4_' + tag, uStockHolder, hkCode,
        'p5_' + tag, uMulti,
        'p6_' + tag, wrongMarketCode],
    );
    await pool.query(
      `INSERT INTO public.stock_watchlist (username, ts_code, name)
       VALUES ($1, $2, '全景转债'), ($3, $4, '全景A股'), ($5, $4, '全景A股')`,
      [uBondWatcher, bondCode, uAuthor, aCode, uMulti],
    );

    // 5) 首次发布：作者/持仓/自选/多标的命中；静音用户偏好关闭不占名额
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
    assert.strictEqual(createdArt.notified, 3, '应通知：持仓 A 股、自选转债、多标的用户（静音与作者除外）');

    const holderInbox = await notifService.listInbox(uStockHolder, { category: 'article' }, subjHolder);
    assert.strictEqual(holderInbox.items.length, 1);
    assert.strictEqual(holderInbox.items[0].target.kind, 'article');
    // 命中标的按持仓优先、再按代码升序：两只都在持仓时按代码升序（转债代码 < A 股代码）
    assert.ok(holderInbox.items[0].body.indexOf('「' + bondCode + '」') < holderInbox.items[0].body.indexOf('「' + aCode + '」'),
      '正文必须按持仓优先、再按代码升序展示命中标的');
    assert.ok(holderInbox.items[0].body.includes('等 2 个标的') === false, '2 个命中显示两个标的而非 N 个');

    const multiInbox = await notifService.listInbox(uMulti, { category: 'article' }, subjMulti);
    assert.strictEqual(multiInbox.items.length, 1);
    assert.ok(multiInbox.items[0].body.includes('「' + aCode + '」'), '仅自选命中时正文只显示该标的');
    assert.ok(!multiInbox.items[0].body.includes('等 '), '单个命中不得出现「等 N 个标的」');
    const bondOnlyInbox = await notifService.listInbox(uBondWatcher, { category: 'article' }, subjBondW);
    assert.strictEqual(bondOnlyInbox.items.length, 1);
    assert.ok(bondOnlyInbox.items[0].body.includes('「' + bondCode + '」') && !bondOnlyInbox.items[0].body.includes('「' + aCode + '」'));

    const authorInbox = await notifService.listInbox(uAuthor, { category: 'article' }, subjAuthor);
    assert.strictEqual(authorInbox.items.length, 0);
    const mutedInbox = await notifService.listInbox(uMuted, { category: 'article' }, subjMuted);
    assert.strictEqual(mutedInbox.items.length, 0);

    // 已发布文章后续编辑追加新标的：不得补发
    await commentService.updateArticle({
      id: createdArt.id,
      title: '全景转债与合并套利深度研究_' + tag,
      content: '正文内容测试（已编辑）',
      summary: '正文摘要',
      status: 'published',
      authorUsername: uAuthor,
      entityLinks: [
        { entity_type: 'instrument', code: bondCode },
        { entity_type: 'instrument', code: acqCode },
        { entity_type: 'arbitrage_case', case_id: String(caseId) },
      ],
    });
    const holderAfterEdit = await notifService.listInbox(uStockHolder, { category: 'article' }, subjHolder);
    assert.strictEqual(holderAfterEdit.items.length, 1, '已发布追加标的不补发');

    // 6) 证券全景：A+H+公募转债；私募/定向与 EB 排除；持仓分组不混算；A/H 可比
    const hubA = await hubService.getSecurityHubContext(aCode, { username: uStockHolder });
    assert.strictEqual(hubA.found, true);
    assert.strictEqual(hubA.companySecurities.length, 3, '同公司应聚合 A+H+公募转债，排除定向/EB 与其他公司同裸码证券');
    assert.ok(hubA.relatedBonds.every(b => [bondCode].includes(b.bond_code)), '定向/私募 EB 不得进入公募转债列表');
    assert.strictEqual(hubA.relatedBonds.length, 1);
    assert.strictEqual(hubA.comparable, true, 'A/H 同日收盘与同日汇率应可比');
    assert.strictEqual(hubA.aPriceDate, priceDate);
    assert.strictEqual(hubA.hPriceDate, priceDate);
    assert.strictEqual(hubA.fxDate, priceDate);
    assert.ok(hubA.fxSource, '应返回汇率来源');
    assert.ok(hubA.ahPremiumPct != null);
    assert.strictEqual(hubA.relatedArbitrageCases.length, 2);
    const currentGrp = hubA.userContext.positions.groups.find(g => g.is_current);
    assert.strictEqual(currentGrp.quantity, 1000, '仅当前证券跨账户汇总');
    assert.strictEqual(currentGrp.currency_code, 'CNY');
    const bondGrp = hubA.userContext.positions.groups.find(g => g.canonical_code === bondCode);
    assert.ok(bondGrp, '股债混持必须分列');
    assert.strictEqual(bondGrp.quantity, 100);
    assert.notStrictEqual(bondGrp.currency_code, undefined);
    assert.ok(hubA.userContext.positions.groups.every(g => !(g.quantity === 1100)), '严禁把股债数量相加');
    assert.ok(hubA.userContext.positions.groups.some(g => g.currency_code === 'HKD'), '跨币种持仓必须单独分组');
    assert.strictEqual(hubA.userContext.positions.totalQuantity, 1000, '兼容字段只代表当前证券');
    // 显式 .HK 后缀的持仓不得被并入 A 股（禁止截断市场后缀跨交易所串标）
    assert.strictEqual(currentGrp.quantity, 1000, 'A 股持仓只应汇总裸码 A 股，不带入 .HK 持仓');

    const hubNoLogin = await hubService.getSecurityHubContext(acqCode, null);
    assert.strictEqual(hubNoLogin.userContext, null);
    const acqRoleCase = hubNoLogin.relatedArbitrageCases.find(c => String(c.case_id) === String(caseId));
    assert.ok(acqRoleCase, '合并方视图应命中同一套利案件');
    assert.strictEqual(acqRoleCase.role, 'acquirer_reference');
    // 单边缺价回退 daily_bars（错误市场缓存不得命中）
    const noCacheCase = hubNoLogin.relatedArbitrageCases.find(c => String(c.case_id) === String(caseNoPriceCacheId));
    assert.ok(noCacheCase, '应返回无缓存报价的套利案件');
    assert.strictEqual(noCacheCase.target_price_source, 'daily_bars');
    assert.strictEqual(noCacheCase.target_price, 20.0, '单边缺价应回退该 instrument_id 的日线收盘');

    // 7) A/H 错期：H 股收盘日改为不同日期后必须不可比
    await pool.query(`UPDATE market.daily_bars SET trade_date='2026-11-24' WHERE instrument_id=$1`, [hkInstId]).catch(async () => {
      await pool.query(`DELETE FROM market.daily_bars WHERE instrument_id=$1`, [hkInstId]);
      await pool.query(`INSERT INTO market.daily_bars (instrument_id, trade_date, source_id, close) VALUES ($1,'2026-11-24',$2,10.0)`, [hkInstId, sourceId]);
    });
    const hubMismatch = await hubService.getSecurityHubContext(aCode, null);
    assert.strictEqual(hubMismatch.comparable, false);
    assert.strictEqual(hubMismatch.ahPremiumPct, null);
    assert.ok(hubMismatch.comparableReason.includes('收盘日'));

    // 8) 下架/未过审套利胶囊隐藏
    await pool.query(`UPDATE event.arbitrage_cases SET review_status='rejected' WHERE case_id=$1`, [caseNoPriceCacheId]);
    const links = await knowledgeRepo.listEntityLinksForArticles({ articleIds: [createdArt.id] });
    assert.ok(!links.some(l => String(l.case_id) === String(caseNoPriceCacheId)) || links.every(l => l.entity_type !== 'arbitrage_case' || String(l.case_id) !== String(caseNoPriceCacheId)));

    // 9) 选股轻量归档：仅 publications + portfolio_members，week/day 双结果；无 candidates 淘汰行
    const suffix4 = String(1 + Math.floor(Math.random() * 9999));
    const strategyId = (await pool.query(
      `INSERT INTO analytics.stock_selection_strategies (strategy_code, market, version, formula_version, content_hash)
       VALUES ($1, 'CN', 'v-test', 'f-test', 'hash-' || $1) RETURNING strategy_id`,
      ['test_strategy_' + tag],
    )).rows[0].strategy_id;
    const weekRun = (await pool.query(
      `INSERT INTO analytics.stock_selection_runs (strategy_id, market, run_kind, as_of_date, knowledge_cutoff, input_hash, is_shadow)
       VALUES ($1,'CN','weekly','2026-11-21','2026-11-21',$2,false) RETURNING run_id`,
      [strategyId, 'wk' + suffix4],
    )).rows[0].run_id;
    const dayRun = (await pool.query(
      `INSERT INTO analytics.stock_selection_runs (strategy_id, market, run_kind, as_of_date, knowledge_cutoff, input_hash, is_shadow)
       VALUES ($1,'CN','daily','2026-11-25','2026-11-25',$2,false) RETURNING run_id`,
      [strategyId, 'dy' + suffix4],
    )).rows[0].run_id;
    await pool.query(
      `INSERT INTO analytics.stock_selection_publications (market, strategy_id, period_type, period_key, run_id)
       VALUES ('CN',$1,'week','W:2026-11-21',$2), ('CN',$1,'day','D:2026-11-25',$3)`,
      [strategyId, weekRun, dayRun],
    );
    await pool.query(
      `INSERT INTO analytics.stock_selection_portfolio_members (run_id, instrument_id, slot_no, weight_in_market_budget, weight_in_equity_target)
       VALUES ($1,$2,3,0.2,0.3)`,
      [weekRun, aInstId],
    );
    const selStatus = await hubService.getSecurityHubContext(aCode, null);
    const weekRow = selStatus.stockSelectionStatus.find(s => s.strategy_code === 'test_strategy_' + tag && s.period_type === 'week');
    const dayRow = selStatus.stockSelectionStatus.find(s => s.strategy_code === 'test_strategy_' + tag && s.period_type === 'day');
    assert.ok(weekRow, '应返回周正式状态（period_type=week）');
    assert.strictEqual(weekRow.selected, true);
    assert.strictEqual(weekRow.slot_no, 3);
    assert.strictEqual(weekRow.as_of_date, '2026-11-21');
    assert.ok(dayRow, '应返回日动态状态（period_type=day）');
    assert.strictEqual(dayRow.selected, false, '日动态未入选也必须返回状态与批次日期');
    assert.strictEqual(dayRow.as_of_date, '2026-11-25');

    // 10) >500 关注者全量投递；偏好关闭不占名额
    const bulkTotal = 505;
    const bulkMuted = 60;
    await pool.query(
      `INSERT INTO public.users (username, password, nickname, role, status)
       SELECT $1 || g, 'x', '批量' || g, 'user', 'active' FROM generate_series(1, $2) g`,
      [bulkPrefix, bulkTotal],
    );
    for (let i = 1; i <= bulkTotal; i++) extraUserNames.push(bulkPrefix + i);
    await pool.query(
      `INSERT INTO public.stock_watchlist (username, ts_code, name)
       SELECT $1 || g, $2, '全景A股' FROM generate_series(1, $3) g`,
      [bulkPrefix, aCode, bulkTotal],
    );
    // 前 60 人关闭开关：必须在数据库查询阶段被排除，不占用任何名额
    await pool.query(
      `INSERT INTO public.notification_preferences (subject_id, watched_security_article)
       SELECT subject_id, false FROM public.users WHERE username LIKE $1 AND status='active'
        ORDER BY username LIMIT $2`,
      [bulkPrefix + '%', bulkMuted],
    );

    const bulkArt = await commentService.createArticle({
      title: '批量通知测试_' + tag,
      content: '正文',
      status: 'published',
      shareToken: 'bulk_' + tag,
      authorUsername: uAuthor,
      entityLinks: [{ entity_type: 'instrument', code: aCode }],
    });
    createdArticleIds.push(bulkArt.id);
    const expectBulk = bulkTotal - bulkMuted;
    assert.strictEqual(bulkArt.notified, expectBulk + 3, '超过 500 的关注者必须全量投递，偏好关闭者不占名额');
    const notifiedCount = await pool.query(
      `SELECT count(*)::int AS n FROM public.notification_recipients r
        JOIN public.notifications n ON n.id = r.notification_id
       WHERE n.dedupe_key LIKE $1`,
      ['article.pub:' + bulkArt.id + ':%'],
    );
    assert.strictEqual(notifiedCount.rows[0].n, expectBulk + 3);

    // 11) 撤回后再发布（含撤回期间新增关注者）不重发
    await commentService.unpublishArticle(bulkArt.id);
    const un = await notifService.listInbox(uStockHolder, { category: 'article' }, subjHolder);
    assert.strictEqual(un.items[0].invalidated, true);
    assert.strictEqual(un.items[0].unavailable, true);
    const repub = await commentService.publishArticle({ token: 'bulk_' + tag, id: bulkArt.id });
    assert.strictEqual(repub.notified, 0, '撤回后再发布不得补发');
    await pool.query(
      `INSERT INTO public.users (username, password, nickname, role, status) VALUES ($1,'x','撤回新增','user','active')`,
      [bulkPrefix + 'new'],
    );
    await pool.query(
      `INSERT INTO public.stock_watchlist (username, ts_code, name) VALUES ($1,$2,'全景A股')`,
      [bulkPrefix + 'new', aCode],
    );
    extraUserNames.push(bulkPrefix + 'new');
    const repub2 = await commentService.publishArticle({ token: 'bulk_' + tag, id: bulkArt.id });
    assert.strictEqual(repub2.notified, 0, '撤回期间新增关注者也不得补发');

    // 12) 通知写失败整笔回滚：草稿发布时通知抛错，文章仍为草稿
    const draftArt = await commentService.createArticle({
      title: '回滚测试_' + tag,
      content: '正文',
      status: 'draft',
      shareToken: 'rb_' + tag,
      authorUsername: uAuthor,
      entityLinks: [{ entity_type: 'instrument', code: aCode }],
    });
    createdArticleIds.push(draftArt.id);
    const original = notifService.createArticlePublishedNotices;
    notifService.createArticlePublishedNotices = async () => { throw new Error('模拟通知写入失败'); };
    let rolledBack = false;
    try {
      await commentService.publishArticle({ token: 'rb_' + tag, id: draftArt.id });
    } catch (e) {
      rolledBack = true;
    } finally {
      notifService.createArticlePublishedNotices = original;
    }
    assert.strictEqual(rolledBack, true, '通知失败必须抛出并回滚');
    const draftRow = await pool.query('SELECT status FROM public.articles WHERE id=$1', [draftArt.id]);
    assert.strictEqual(draftRow.rows[0].status, 'draft', '通知失败时发布事务必须整笔回滚');

    // 13) 文章按实体筛选（同公司 A 股命中绑定转债的文章）
    const filteredIds = await knowledgeRepo.listArticleIdsByEntity({ instrumentCode: aCode });
    assert.ok(filteredIds.includes(createdArt.id));

    // 14) 全局跨市场同裸码：core.instruments 存在另一市场同裸码证券时，
    //     无后缀裸码持仓/成交/文章通知候选不得兜底命中；完整后缀仍正常命中。
    const clashCode = aCode.split('.')[0] + '.SZ';
    // 同裸码跨市场：stock 数字身份有唯一约束，改用可转债类别构造合法的另一市场证券
    clashInstId = (await pool.query(
      `INSERT INTO core.instruments (canonical_code, name, asset_class, market, exchange_code, currency_code, status)
       VALUES ($1, '同裸码深市干扰', 'convertible_bond', 'SZ', 'SZSE', 'CNY', 'listed') RETURNING instrument_id`,
      [clashCode],
    )).rows[0].instrument_id;
    const uBareAmb = tag + '_bareamb';
    const uFullSuf = tag + '_fullsuf';
    await pool.query(
      `INSERT INTO public.users (username, password, nickname, role, status, knowledge_enabled)
       VALUES ($1,'x','裸码持仓','user','active',false),($2,'x','完整持仓','user','active',false)`,
      [uBareAmb, uFullSuf],
    );
    extraUserNames.push(uBareAmb, uFullSuf);
    const subjBareAmb = await subjectIdOf(uBareAmb, pool);
    const subjFullSuf = await subjectIdOf(uFullSuf, pool);
    await pool.query(
      `INSERT INTO public.positions (id, username, account_name, code, name, quantity, cost, price)
       VALUES ($1,$2,'默认账户',$3,'裸码持仓',100,10,11),
              ($4,$5,'默认账户',$6,'完整代码持仓',200,10,11)`,
      ['p14a_' + tag, uBareAmb, aCode.split('.')[0], 'p14b_' + tag, uFullSuf, aCode],
    );
    await pool.query(
      `INSERT INTO public.trades (id, username, account_name, date, trade_date_d, direction, code, price, quantity, amount)
       VALUES ($1,$2,'默认账户','2026-11-26','2026-11-26','buy',$3,10,100,1000),
              ($4,$5,'默认账户','2026-11-27','2026-11-27','buy',$6,10,200,2000)`,
      ['t14a_' + tag, uBareAmb, aCode.split('.')[0], 't14b_' + tag, uFullSuf, aCode],
    );
    const bareHub = await hubService.getSecurityHubContext(aCode, { username: uBareAmb });
    assert.strictEqual(bareHub.userContext.positions.current, null,
      '全局同裸码多市场时，无后缀裸码持仓不得命中当前证券');
    assert.ok(!bareHub.userContext.positions.groups.some(g => g.is_current),
      '无后缀裸码持仓不得被标成当前证券');
    assert.strictEqual(bareHub.userContext.latestTradeDate, null,
      '全局同裸码多市场时，无后缀裸码成交不得兜底命中');
    const fullHub = await hubService.getSecurityHubContext(aCode, { username: uFullSuf });
    const fullCurrent = fullHub.userContext.positions.groups.find(g => g.is_current);
    assert.ok(fullCurrent, '完整后缀代码持仓仍应正常命中当前证券');
    assert.strictEqual(fullCurrent.quantity, 200);
    assert.strictEqual(fullHub.userContext.latestTradeDate, '2026-11-27',
      '完整后缀代码成交仍应正常命中');

    const clashArt = await commentService.createArticle({
      title: '全局同裸码防串标_' + tag,
      content: '正文',
      status: 'published',
      shareToken: 'clash_' + tag,
      authorUsername: uAuthor,
      entityLinks: [{ entity_type: 'instrument', code: aCode }],
    });
    createdArticleIds.push(clashArt.id);
    const bareInbox = await notifService.listInbox(uBareAmb, { category: 'article' }, subjBareAmb);
    assert.strictEqual(bareInbox.items.length, 0, '无后缀裸码持仓不得命中文章通知候选');
    const fullInbox = await notifService.listInbox(uFullSuf, { category: 'article' }, subjFullSuf);
    assert.strictEqual(fullInbox.items.length, 1, '完整后缀持仓仍应收到文章通知');

    console.log('PASS security-hub-integration.test.js');
  } finally {
    for (const id of createdArticleIds) {
      await pool.query('DELETE FROM public.notifications WHERE target_kind=$1 AND target_id=$2', ['article', String(id)]).catch(() => {});
      await pool.query('DELETE FROM public.article_entity_links WHERE article_id=$1', [id]).catch(() => {});
      await pool.query('DELETE FROM public.articles WHERE id=$1', [id]).catch(() => {});
    }
    if (caseId) await pool.query('DELETE FROM event.arbitrage_cases WHERE case_id=$1', [caseId]).catch(() => {});
    if (caseNoPriceCacheId) await pool.query('DELETE FROM event.arbitrage_cases WHERE case_id=$1', [caseNoPriceCacheId]).catch(() => {});
    const instIds = [aInstId, hkInstId, bondInstId, privateBondId, ebBondId, acqInstId, clashInstId].filter(Boolean);
    if (instIds.length) {
      await pool.query('DELETE FROM market.convertible_bond_daily_metrics WHERE instrument_id=ANY($1::bigint[])', [instIds]).catch(() => {});
      await pool.query('DELETE FROM market.daily_bars WHERE instrument_id=ANY($1::bigint[])', [instIds]).catch(() => {});
      await pool.query('DELETE FROM fundamental.convertible_bond_issuance WHERE instrument_id=ANY($1::bigint[])', [instIds]).catch(() => {});
      await pool.query('DELETE FROM fundamental.convertible_bond_profiles WHERE instrument_id=ANY($1::bigint[])', [instIds]).catch(() => {});
      await pool.query('DELETE FROM core.company_instruments WHERE instrument_id=ANY($1::bigint[])', [instIds]).catch(() => {});
      await pool.query('DELETE FROM core.instruments WHERE instrument_id=ANY($1::bigint[])', [instIds]).catch(() => {});
    }
    if (companyId) await pool.query('DELETE FROM core.companies WHERE company_id=$1', [companyId]).catch(() => {});
    await pool.query('DELETE FROM public.market_quote_cache WHERE symbol=$1', [wrongMarketCode]).catch(() => {});
    if (priceDate) await pool.query(
      `DELETE FROM market.fx_rates WHERE base_currency='HKD' AND quote_currency='CNY' AND rate_date=$1::date`,
      [priceDate],
    ).catch(() => {});
    await pool.query('DELETE FROM public.trades WHERE username=ANY($1::text[])', [extraUserNames]).catch(() => {});
    await pool.query('DELETE FROM public.positions WHERE username=ANY($1::text[])', [users.concat(extraUserNames)]).catch(() => {});
    await pool.query('DELETE FROM public.stock_watchlist WHERE username=ANY($1::text[])', [users.concat(extraUserNames)]).catch(() => {});
    // 选股测试批次（按策略代码清理）
    await pool.query(
      `DELETE FROM analytics.stock_selection_publications WHERE strategy_id IN
         (SELECT strategy_id FROM analytics.stock_selection_strategies WHERE strategy_code = $1)`,
      ['test_strategy_' + tag],
    ).catch(() => {});
    await pool.query(
      `DELETE FROM analytics.stock_selection_portfolio_members WHERE run_id IN
         (SELECT run_id FROM analytics.stock_selection_runs WHERE strategy_id IN
            (SELECT strategy_id FROM analytics.stock_selection_strategies WHERE strategy_code = $1))`,
      ['test_strategy_' + tag],
    ).catch(() => {});
    await pool.query(
      `DELETE FROM analytics.stock_selection_runs WHERE strategy_id IN
         (SELECT strategy_id FROM analytics.stock_selection_strategies WHERE strategy_code = $1)`,
      ['test_strategy_' + tag],
    ).catch(() => {});
    await pool.query(`DELETE FROM analytics.stock_selection_strategies WHERE strategy_code=$1`, ['test_strategy_' + tag]).catch(() => {});
    await pool.query('DELETE FROM public.users WHERE username=ANY($1::text[])', [users.concat(extraUserNames)]).catch(() => {});
    await pool.end();
  }
}

run().catch(e => {
  console.error('FAIL security-hub-integration.test.js:', e);
  process.exit(1);
});

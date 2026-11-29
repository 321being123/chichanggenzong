const assert = require('assert');
const { subjectIdOf } = require('./helpers/session-subject');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const { pool } = require('../db');
const { MIGRATIONS } = require('../db/migrations');
require('../services/tencentQuote').fetchTencentQuotes = async () => new Map();
const service = require('../services/arbitrageService');

async function main() {
  // 路由层：非法机会编号必须先被拦下，不能带着 NaN 打到数据库（否则 500 而非 404）
  const arbitrageRoutes = fs.readFileSync(path.join(__dirname, '..', 'routes', 'arbitrage.js'), 'utf8');
  const detailStart = arbitrageRoutes.indexOf("router.get('/:caseId'");
  const detailBlock = detailStart >= 0 ? arbitrageRoutes.slice(detailStart, detailStart + 400) : '';
  assert.ok(/\/\^\[1-9\]\\d\*\$\/\.test\(req\.params\.caseId\)/.test(detailBlock),
    '套利详情路由缺少机会编号格式校验（非法编号会打到数据库并返回 500）');
  await require('../db').runMigrations();
  const prefix = 'test_arb_seen_' + Date.now();
  const users = [prefix + '_a', prefix + '_b'];
  const ids = [];
  let buyerDocumentId;
  try {
    await pool.query('INSERT INTO users(username,password) SELECT unnest($1::text[]), $2', [users, 'test-only']);
    const source = await pool.query('SELECT source_id FROM ops.data_sources ORDER BY source_id LIMIT 1');
    for (const [index, strategy] of ['a_cash_offer', 'a_cash_offer', 'hk_privatisation'].entries()) {
      const created = await pool.query(`INSERT INTO event.arbitrage_cases
        (market,strategy_type,source_id,source_key,offer_price,event_status,review_status,announced_at)
        VALUES($1,$2,$3,$4,10,'in_progress','approved',now()+interval '1 day') RETURNING case_id`,
      [strategy === 'hk_privatisation' ? 'HK' : 'CN', strategy, source.rows[0].source_id, prefix + index]);
      ids.push(created.rows[0].case_id);
    }
    // 线上反馈 #129 后红点提醒默认关闭，这里显式开启，保留「未看计数」本来的验证意图
    const unreadSubj = await subjectIdOf(users[0], pool);
    await pool.query(
      `INSERT INTO public.notification_preferences (subject_id, arbitrage_unread_badge) VALUES ($1, TRUE)
       ON CONFLICT (subject_id) DO UPDATE SET arbitrage_unread_badge = TRUE`,
      [unreadSubj]
    );
    let list = await service.getArbitrageList('a_stock', 1, 2000, users[0]);
    const initialUnread = await service.getArbitrageUnreadCount(users[0]);
    assert(initialUnread >= 3);
    const buyerDoc = await pool.query(`INSERT INTO event.documents(document_type,title,source_id,url)
      VALUES('announcement',$1,$2,$3) RETURNING document_id`, [
      '兴业银锡：关于对外投资要约收购威领股份的进展公告', source.rows[0].source_id, prefix,
    ]);
    buyerDocumentId = buyerDoc.rows[0].document_id;
    const buyer = await pool.query(`INSERT INTO event.arbitrage_cases
      (market,strategy_type,source_id,source_key,offer_price,event_status,review_status,primary_document_id)
      VALUES('CN','a_cash_offer',$1,$2,286,'proposed','approved',$3) RETURNING case_id`,
    [source.rows[0].source_id, prefix + '_buyer', buyerDocumentId]);
    const buyerId = buyer.rows[0].case_id;
    assert(!(await service.getArbitrageList('a_stock', 1, 2000, users[0])).rows.some(r => r.case_id === buyerId), '旧版已批准的买方案件也必须从公开列表排除');
    assert.equal(await service.getArbitrageDetail(buyerId, users[0]), null, '公开详情与列表使用同一主体规则');
    assert.equal(await service.getArbitrageUnreadCount(users[0]), initialUnread, '错误买方案件不能计入未看数');
    assert.equal(await service.markArbitrageSeen(users[0], buyerId), false, '错误买方案件不能保存公开阅读标记');
    assert.strictEqual((await service.getArbitrageList('a_stock', 1, 1, users[0])).unreadCount, initialUnread, '总数覆盖其他策略和其他分页');
    assert.strictEqual(await service.getArbitrageUnreadCount(), 0, '游客不显示个人未看数');
    assert(list.rows.find(r => r.case_id === ids[0]).is_new);
    assert(list.canMarkSeen);
    assert.strictEqual((await service.getArbitrageDetail(ids[0], users[0])).is_new, true, '打开详情不会自动已看');
    assert((await service.getArbitrageList('hk_privatisation', 1, 2000, users[0])).rows.find(r => r.case_id === ids[2]).is_new);
    await Promise.all(ids.slice(0, 2).map(id => service.markArbitrageSeen(users[0], id)));
    list = await service.getArbitrageList('a_stock', 1, 2000, users[0]);
    ids.slice(0, 2).forEach(id => assert.strictEqual(list.rows.find(r => r.case_id === id).is_new, false, '并发标记不能丢失'));
    assert.strictEqual(await service.getArbitrageUnreadCount(users[0]), initialUnread - 2);
    assert.strictEqual((await service.getArbitrageDetail(ids[0], users[1])).is_new, true, '不同用户互不影响');
    assert.strictEqual((await service.getArbitrageDetail(ids[0])).is_new, null, '游客没有个人阅读状态');
    assert.strictEqual(await service.markArbitrageSeen(users[0], ids[0]), true, '重复标记幂等');
    await MIGRATIONS.find(m => m.version === '163_arbitrage_seen_cases').up();
    assert.strictEqual((await service.getArbitrageDetail(ids[0], users[0])).is_new, false, '重复迁移不覆盖记录');
    await pool.query("UPDATE event.arbitrage_cases SET review_status='pending' WHERE case_id=$1", [ids[2]]);
    assert.strictEqual(await service.markArbitrageSeen(users[0], ids[2]), false, '未公开机会不能标记');
    await pool.query("UPDATE event.arbitrage_cases SET review_status='approved' WHERE case_id=$1", [ids[2]]);
    assert.strictEqual((await service.getArbitrageDetail(ids[2], users[0])).is_new, true, '后审核公开的机会仍为新');
    await testApi(users, ids);
    const publicLists = await Promise.all(['a_stock', 'hk_privatisation', 'hk_rights'].map(type => service.getArbitrageList(type, 1, 2000, users[0])));
    for (const list of publicLists) {
      for (const row of list.rows) await service.markArbitrageSeen(users[0], row.case_id);
    }
    assert.strictEqual(await service.getArbitrageUnreadCount(users[0]), 0, '全部公开机会已看后计数归零');
    await testFrontend();
    console.log('套利阅读状态：真实落库、账号隔离、并发幂等、新旧排序及失败保留通过');
  } finally {
    await pool.query('DELETE FROM event.arbitrage_cases WHERE source_key LIKE $1', [prefix + '%']);
    if (buyerDocumentId) await pool.query('DELETE FROM event.documents WHERE document_id=$1', [buyerDocumentId]);
    await pool.query('DELETE FROM users WHERE username=ANY($1::text[])', [users]);
    await pool.end();
  }
}

async function testApi(users, ids) {
  const app = require('express')();
  app.use(require('express').json());
  let user = null;
  const version = await pool.query('SELECT auth_version FROM users WHERE username=$1', [users[1]]);
  // F04：登录态必须带该用户真实主体身份，否则真实 requireLogin 会判失效。
  // user 在用例中途才被赋值，因此每次请求都按当前 user 取（带缓存），不能在启动时算一次。
  const subjectCache = new Map();
  const subjectFor = async name => {
    if (!subjectCache.has(name)) subjectCache.set(name, await subjectIdOf(name));
    return subjectCache.get(name);
  };
  app.use(async (req, res, next) => {
    try {
      req.session = user
        ? { user, authVersion: version.rows[0].auth_version, subjectId: await subjectFor(user) }
        : {};
      next();
    } catch (error) { next(error); }
  });
  app.use('/api/arbitrage', require('../routes/arbitrage'));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const url = 'http://127.0.0.1:' + server.address().port + '/api/arbitrage';
  try {
    assert.strictEqual((await fetch(url + '/' + ids[0] + '/seen', { method: 'POST' })).status, 401);
    user = users[1];
    // 线上反馈 #129 后默认关闭，这里同样显式开启，验证接口层的未读计数
    const apiSubj = await subjectFor(users[1]);
    await pool.query(
      `INSERT INTO public.notification_preferences (subject_id, arbitrage_unread_badge) VALUES ($1, TRUE)
       ON CONFLICT (subject_id) DO UPDATE SET arbitrage_unread_badge = TRUE`,
      [apiSubj]
    );
    const countResponse = await fetch(url + '/unread-count');
    assert.strictEqual(countResponse.status, 200, '计数路由不能被详情路由截获');
    assert.strictEqual(countResponse.headers.get('cache-control'), 'private, no-store');
    const initialUnread = (await countResponse.json()).unreadCount;
    assert.strictEqual((await fetch(url + '/1abc/seen', { method: 'POST' })).status, 400);
    const result = await fetch(url + '/' + ids[0] + '/seen', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: users[0] }) });
    assert.strictEqual(result.status, 200);
    assert.strictEqual((await result.json()).unreadCount, initialUnread - 1);
    assert.strictEqual((await service.getArbitrageDetail(ids[0], users[1])).is_new, false);
    assert.strictEqual((await service.getArbitrageDetail(ids[2], users[0])).is_new, true);
    const list = await fetch(url + '?type=a_stock');
    assert.strictEqual(list.headers.get('cache-control'), 'private, no-store');
    user = null;
    assert.strictEqual((await (await fetch(url + '/unread-count')).json()).unreadCount, 0);
    const guest = await (await fetch(url + '?type=a_stock')).json();
    assert.strictEqual(guest.canMarkSeen, false);
    assert(guest.rows.every(row => row.is_new === null));
  } finally { await new Promise(resolve => server.close(resolve)); }
}

async function testFrontend() {
  const script = fs.readFileSync(path.join(__dirname, '../../public/js/arbitrage.js'), 'utf8');
  // 批次4：取数与页签/已看状态已拆入 Presenter（presenters/arbitrage-presenter.js），按 HTML 待接入的加载顺序补载。
  const presenterScript = fs.readFileSync(path.join(__dirname, '../../public/js/presenters/arbitrage-presenter.js'), 'utf8');
  // 与 index.html 真实加载顺序一致：utils.js 提供全局 num/pctv 共享格式器（R-17 后 arbitrage 不再自带）
  const utilsScript = fs.readFileSync(path.join(__dirname, '../../public/js/utils.js'), 'utf8');
  // 批次4：页面取数经统一客户端发送，须按真实加载顺序先载入底座，否则站点请求桩拦不到调用。
  const clientScript = fs.readFileSync(path.join(__dirname, '../../public/js/api/client.js'), 'utf8');
  const dom = new JSDOM('<button class="main-tab" data-main="arbitrage">套利机会<span id="arb-unread-count" hidden></span></button><div id="arb-table"></div><div id="arb-status"></div><div id="arb-detail"></div>', { runScripts: 'outside-only', url: 'http://localhost/', pretendToBeVisual: true });
  const w = dom.window;
  w.eval(utilsScript);
  w.eval(clientScript);
  w.eval(script);
  w.eval(presenterScript);
  const badge = w.document.getElementById('arb-unread-count');
  w.renderArbUnreadCount(12);
  assert.strictEqual(badge.textContent, '12');
  assert.strictEqual(badge.hidden, false);
  assert.strictEqual(badge.style.width, badge.style.height, '多位数字仍保持圆形');
  w.username = 'test-reader';
  // 线上反馈 #129 后红点默认关闭：这里显式开启，才进入「请求在途」的分支
  w.arbState.badgeEnabled = true;
  let finishCount;
  w.fetch = () => new Promise(resolve => { finishCount = resolve; });
  const pendingCount = w.loadArbUnreadCount();
  w.renderArbUnreadCount(0);
  finishCount({ ok: true, json: async () => ({ unreadCount: 12 }) });
  await pendingCount;
  assert.strictEqual(badge.hidden, true, '延迟计数不能恢复已经清除的红点');
  for (const type of ['a_stock', 'hk_privatisation', 'hk_rights']) {
    w.arbState.type = type;
    w.arbState.data = { canMarkSeen: true, rows: [{ case_id: 1, name: '老机会', is_new: false }, { case_id: 2, name: '新机会', is_new: true }] };
    w.renderArbTable(w.arbState.data);
    const d = w.document;
    assert(d.querySelector('tbody tr:first-child').textContent.includes('新机会'));
    assert.strictEqual(d.querySelectorAll('[data-arb-seen]').length, 1);
    const rows = d.querySelectorAll('tbody tr');
    rows.forEach(row => assert.strictEqual(row.cells.length, d.querySelectorAll('th').length));
    w.fetch = async () => ({ ok: false, json: async () => ({ error: '保存失败' }) });
    await w.markArbSeen(2);
    assert.strictEqual(w.arbState.data.rows[1].is_new, true);
    assert.strictEqual(d.querySelector('[data-arb-seen]').disabled, false);
    w.fetch = async () => ({ ok: true, json: async () => ({ ok: true, unreadCount: 0 }) });
    await w.markArbSeen(2);
    assert.strictEqual(d.querySelector('[data-arb-seen]'), null);
    assert.strictEqual(w.arbState.data.rows[1].is_new, false);
    assert.strictEqual(badge.hidden, true, '看完后红点消失');
  }
  dom.window.close();
}

main().catch(error => { console.error(error); process.exitCode = 1; });

// @test-tier: pure
// 线上反馈 #301 / #302 / #305 / #306 / #307 / #308 / #309 / #310 跨层接缝回归测试
// 遵守 site-regression-test 规范：走真实函数/服务/Express 桥/JSDOM，覆盖毒性夹具与负向收口。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');
const { JSDOM } = require('jsdom');
const { withExpressBridge, TOXIC_FIXTURES, assertSettledUI } = require('./helpers/regression-harness');

const root = path.resolve(__dirname, '../..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

let passed = 0;
let failed = 0;
async function run(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  OK:', name);
  } catch (err) {
    failed++;
    console.error('  FAIL:', name, '-', err && err.stack ? err.stack : err);
  }
}

(async () => {
  // 1. #301: 上市可转债与可转债安全性 Excel 导出，持仓行琥珀底色 + 左侧色条，非持仓保持原样式
  await run('#301 bondListExport & bondSafetyExport highlight held bonds only', async () => {
    const { buildBondListWorkbook, COLUMNS } = require('../services/bondListExport');
    const makeRow = (code, safety) => {
      const row = {};
      for (const [k] of COLUMNS) {
        if (k === 'bond_code') row[k] = code;
        else if (k === 'bond_name') row[k] = '转债' + code;
        else if (k === 'stock_name') row[k] = '正股' + code;
        else if (k === 'safety') row[k] = safety;
        else if (k === 'maturity_date') row[k] = '2028-06-01';
        else if (k === 'change_pct') row[k] = 0.015;
        else if (k === 'stock_change_pct') row[k] = -0.02;
        else row[k] = 100;
      }
      return row;
    };
    const listWb = await buildBondListWorkbook([makeRow('110081', '中风险'), makeRow('127049', '低风险')], { heldCodes: ['110081.SH'] });
    const listSheet = listWb.getWorksheet('上市可转债');
    const heldCell = listSheet.getRow(2).getCell(1);
    const otherCell = listSheet.getRow(3).getCell(1);
    assert.strictEqual(heldCell.fill && heldCell.fill.fgColor && heldCell.fill.fgColor.argb, 'FFFFFBEB', '持仓行首格必须使用 #fffbeb 琥珀底色');
    assert.strictEqual(heldCell.border && heldCell.border.left && heldCell.border.left.color && heldCell.border.left.color.argb, 'FFD97706', '持仓行首格必须带 #d97706 左侧色条');
    const safetyColIdx = COLUMNS.findIndex(([k]) => k === 'safety') + 1;
    assert.strictEqual(listSheet.getRow(2).getCell(safetyColIdx).fill.fgColor.argb, 'FFFEF9C3', '安全性标签 pill 颜色不被持仓底色覆盖');
    assert.notStrictEqual(otherCell.fill && otherCell.fill.fgColor && otherCell.fill.fgColor.argb, 'FFFFFBEB', '非持仓行不得误标琥珀底色');

    const { buildBondSafetyWorkbook } = require('../services/bondSafetyExport');
    const safetyWb = await buildBondSafetyWorkbook([
      { bond_code: '110081.SH', bond_name: '闻泰转债', stock_name: '*ST闻泰', bond_price: 75.03, change_pct: -1.08, safety: '中风险' },
      { bond_code: '127049.SZ', bond_name: '希望转2', stock_name: '新希望', bond_price: 101.36, change_pct: 0.5, safety: '安全' },
    ], { heldCodes: ['110081'] });
    const sSheet = safetyWb.getWorksheet('可转债安全性');
    assert.strictEqual(sSheet.getRow(2).getCell(1).fill.fgColor.argb, 'FFFFFBEB', '安全性导出持仓行必须标黄');
    assert.strictEqual(sSheet.getRow(2).getCell(1).border.left.color.argb, 'FFD97706', '安全性导出持仓行必须带左侧色条');
    assert.strictEqual(sSheet.getRow(2).getCell(16).fill.fgColor.argb, 'FFFFFF00', '安全性评级单元格颜色不被覆盖');
    assert.notStrictEqual(sSheet.getRow(3).getCell(1).fill && sSheet.getRow(3).getCell(1).fill.fgColor && sSheet.getRow(3).getCell(1).fill.fgColor.argb, 'FFFFFBEB');
    // 经真实 ExcelJS 写入并读回二进制验证序列化不损坏
    const buf = await listWb.xlsx.writeBuffer();
    const reread = new ExcelJS.Workbook();
    await reread.xlsx.load(buf);
    assert.strictEqual(reread.getWorksheet('上市可转债').getRow(2).getCell(1).fill.fgColor.argb, 'FFFFFBEB');
  });

  // 2. #305: 繁简归一、除牌排除、港股子类型区分（私有化/要约/供股权）及合并页签渲染
  await run('#305 HK arbitrage normalization, delisting exclusion, subtype & merged tab UI', async () => {
    const rules = require('../services/arbitrageRules');
    const sync = require('../services/arbitrageAnnouncementSync');
    assert.strictEqual(rules.PARSER_VERSION, '2.0.11');
    const title02885 = '聯合公告\n(1)申萬宏源融資（香港）有限公司為及代表要約人提出無條件強制性現金要約，以收購本公司全部已發行股份（要約人、其最終實益擁有人及彼等的任何一致行動人士已擁有及╱或同意收購者除外）截止(2)要約結果；(3)要約結算；及(4)本公司公眾持股量';
    const upd = sync.detectUpdate(title02885, 'hkex');
    assert.ok(upd && upd.status === 'completed' && upd.strategyType === 'hk_privatisation', '02885.HK 繁体截止/结果/结算必须识别为 completed');
    assert.strictEqual(sync.classifyTitle(title02885, 'hkex'), null, '终态公告不得新建进行中案例');
    assert.strictEqual(rules.classifyHkArbitrageSubtype(title02885, 'hk_privatisation'), 'offer', '无条件强制性现金要约必须归为 offer（要约）');

    const title01905 = '聯合公告 - 有關以下事項的先決條件達成狀況的更新：( 1 ) 內資股要約人提出附帶先決條件的自願現金部分要約以收購本公司已發行股本中的1 ,244,831,880 股內資股';
    assert.strictEqual(rules.classifyHkArbitrageSubtype(title01905, 'hk_privatisation'), 'offer', '自愿现金部分要约必须归为 offer');
    assert.strictEqual(rules.classifyHkArbitrageSubtype('建議以協議安排方式將本公司私有化', 'hk_privatisation'), 'privatisation');
    assert.strictEqual(rules.classifyHkArbitrageSubtype('建議按每持有兩股股份獲發一股供股股份進行供股', 'hk_rights'), 'rights');

    const delistingTitle = '(1) 上市委員會有關取消上市地位之決定；及(2) 聯席公司秘書辭任';
    assert.strictEqual(rules.isHkDelistingOnlyTitle(delistingTitle), true, '纯取消上市地位公告必须被识别');
    assert.strictEqual(sync.classifyTitle(delistingTitle, 'hkex'), null, '纯除牌公告不得建套利案例');

    // #305 防误伤：含「建議撤銷上市地位」「預期要約截止」「擬進行結算」的提议中案件绝不能被判定为已结束
    const activeProposalWithCancel = '公告(1)建議根據公司法第86條透過協議安排方式建議購回盛龍錦秀國際有限公司之股份(2)建議撤銷盛龍錦秀國際有限公司之上市地位(3)恢復股份買賣';
    assert.strictEqual(sync.detectUpdate(activeProposalWithCancel, 'hkex'), null, '「建議撤銷上市地位」不得误关进行中案件');
    assert.strictEqual(sync.detectUpdate('聯合公告 - 預期要約截止日期及擬進行結算', 'hkex'), null, '预期截止/拟结算不得误关');
    // 校验 SQL 兜底过滤器不再包含会误伤「建議撤銷上市地位」的无守卫撤销上市正则，但仍排除真实要约截止/结果/结算
    const arbRepo = require('../repositories/arbitrageServiceRepository');
    const filterSql = arbRepo.buildCaseFilter(rules.BUYER_OFFER_TITLE_PATTERN);
    assert.ok(!filterSql.includes('撤[銷销回]'), 'SQL buildCaseFilter 不得包含未排除「建议」的撤销上市地位正则');
    assert.ok(filterSql.includes('(?<!預期|預計|预期|预计|擬|拟|建議|建议)(?:要約|要约)'), 'SQL 过滤器必须带前瞻修饰负向排除');

    // 前端合并页签真实 DOM 渲染验证
    const html = read('public/index.html');
    assert.ok(html.includes('data-arb-tab="hk_stock"') && html.includes('港股套利'), 'index.html 必须合并为港股套利页签');
    assert.ok(!html.includes('data-arb-tab="hk_privatisation"'), '不得保留旧港股私有化独立页签');
    assert.ok(!html.includes('data-arb-tab="hk_rights"'), '不得保留旧港股供股权独立页签');

    const dom = new JSDOM('<!doctype html><body><div id="arb-meta"></div><div id="arb-table"></div><div id="arb-detail" hidden></div><div id="arb-list-view"></div></body>', {
      url: 'https://example.test/?main=arbitrage&arb_type=hk_stock',
      runScripts: 'outside-only',
    });
    const w = dom.window;
    w.arbState = { type: 'hk_stock', detailCaseId: null, detailData: null };
    w.num = (v) => (v == null ? '—' : Number(v).toFixed(2));
    w.eval(read('public/js/arbitrage.js'));
    w.renderArbTable({
      total: 3,
      rows: [
        { case_id: 1, strategy_type: 'hk_privatisation', hkSubtype: 'privatisation', hkSubtypeLabel: '私有化', canonical_code: '00751.HK', name: '创维集团', currentPrice: 2.98, offer_price: 4.03, event_status: 'proposed' },
        { case_id: 2, strategy_type: 'hk_privatisation', hkSubtype: 'offer', hkSubtypeLabel: '要约', canonical_code: '01905.HK', name: '海通恒信', currentPrice: 0.9, offer_price: 1.0, event_status: 'proposed' },
        { case_id: 3, strategy_type: 'hk_rights', hkSubtype: 'rights', hkSubtypeLabel: '供股权', canonical_code: '01633.HK', name: '上谕集团', currentPrice: 0.2, subscription_price: 0.15, arbitrageSpace: 12.5, rights_ratio_numerator: 2, rights_ratio_denominator: 1, event_status: 'proposed' },
      ],
    });
    const text = w.document.getElementById('arb-table').textContent;
    assert.ok(text.includes('类型'), '港股套利表必须有类型列');
    assert.ok(text.includes('私有化') && text.includes('要约') && text.includes('供股权'), '合并表格必须同时区分三种港股套利类型');
    assertSettledUI({ window: w, document: w.document, errors: [] });
  });

  // 3. #307: 真实 Express 桥 + 真实 client.js + 真实 feedback-presenter.js，PG revision::text 字符串回执必须转为整数并通过 F-01 校验
  await run('#307 feedback create/edit receipt returns integer revision and passes validReceipt via real client.js', async () => {
    const express = require('express');
    const feedbackService = require('../services/feedbackService');
    const feedbackStore = require('../db/feedback');
    const feedbackServiceRepo = require('../repositories/feedbackServiceRepository');
    const feedbackTodo = require('../services/feedbackTodo');
    const db = require('../db');
    const txControl = require('../repositories/transactionControl');
    const accountsRepo = require('../repositories/accountsRepository');
    const origConnect = db.pool.connect;
    const origBegin = txControl.begin;
    const origCommit = txControl.commit;
    const origRollback = txControl.rollback;
    const origInsert = feedbackStore.insertFeedback;
    const origDup = feedbackStore.findByIdempotencyKey;
    const origEvent = feedbackStore.insertEvent;
    const origNick = accountsRepo.readAccountId;
    const origSelectUser = feedbackServiceRepo.select_public_users;
    const origTodo = feedbackTodo.noteComment;
    const fakeClient = {
      query: async () => ({ rows: [] }),
      release: () => {},
    };
    db.pool.connect = async () => fakeClient;
    txControl.begin = async () => {};
    txControl.commit = async () => {};
    txControl.rollback = async () => {};
    feedbackStore.findByIdempotencyKey = async () => null;
    // 模拟真实 PostgreSQL RETURNING id::text, revision::text（均为字符串！）
    feedbackStore.insertFeedback = async () => ({ id: '900123', revision: '1' });
    feedbackStore.insertEvent = async () => ({});
    accountsRepo.readAccountId = async () => null;
    feedbackServiceRepo.select_public_users = async () => ({ rows: [{ nickname: '存在' }] });
    feedbackTodo.noteComment = async () => ({ created: false });
    try {
      const created = await feedbackService.createFeedback(
        { username: 'tester', isAdmin: false, canModerate: false },
        { type: 'bug', title: '测试标题', description: '测试描述', pagePath: '/?main=ipo', visibility: 'public', clientRequestId: 'req-307-1' },
        []
      );
      assert.strictEqual(created.id, '900123', 'id 保持字符串兼容大整数');
      assert.strictEqual(created.revision, 1, 'revision 必须为数字 1 而非字符串 "1"');
      assert.strictEqual(typeof created.revision, 'number', 'typeof revision === "number"');

      // 幂等重复提交分支也必须返回数字 revision
      const expectedHash = require('crypto').createHash('sha256').update(JSON.stringify({
        title: '测试标题', description: '测试描述', type: 'bug', visibility: 'public',
        pagePath: '/?main=ipo', images: [],
      })).digest('hex');
      feedbackStore.findByIdempotencyKey = async () => ({
        id: '900123', revision: '2',
        requestHash: expectedHash,
      });
      const dup = await feedbackService.createFeedback(
        { username: 'tester', isAdmin: false, canModerate: false },
        { type: 'bug', title: '测试标题', description: '测试描述', pagePath: '/?main=ipo', visibility: 'public', clientRequestId: 'req-307-1' },
        []
      );
      assert.strictEqual(dup.created, false);
      assert.strictEqual(typeof dup.revision, 'number', '幂等返回同样必须是数字 revision');

      // 走真实 Express 桥 + 真实 public/js/api/client.js + feedback-presenter.js + feedback.js
      const app = express();
      app.use(express.json());
      app.post('/api/feedback', (req, res) => {
        res.status(201).json({ id: created.id, revision: created.revision, duplicated: false });
      });
      app.get('/api/feedback/:id', (req, res) => {
        res.json({ feedback: { id: req.params.id, revision: 1, title: '测试标题', description: '测试描述', attachments: [], status: 'new', statusLabel: '未处理', type: 'bug', typeLabel: '错误' }, comments: [], events: [], permissions: {} });
      });
      await withExpressBridge(app, async (bridge) => {
        const dom = new JSDOM('<!doctype html><body></body>', { url: bridge.baseUrl + '/?main=ipo', runScripts: 'outside-only' });
        const w = dom.window;
        w.fetch = bridge.fetch;
        w.username = 'tester';
        w.escapeHtml = (s) => String(s);
        w.eval(read('public/js/api/client.js'));
        w.eval(read('public/js/presenters/feedback-presenter.js'));
        w.eval(read('public/js/feedback.js'));
        w.openFeedbackForm({ source: 'fab' });
        w.document.getElementById('fb-form-title-input').value = '测试标题';
        w.document.getElementById('fb-form-desc').value = '测试描述';
        await w.feedbackPresenter.submitForm();
        const toast = w.document.getElementById('fb-toast-fallback');
        assert.ok(toast && toast.textContent.includes('反馈提交成功'), '必须提示「反馈提交成功」而非待确认: ' + (toast ? toast.textContent : ''));
        assert.strictEqual(w.document.getElementById('fb-form-overlay'), null, '提交成功后表单必须关闭');
        assertSettledUI({ window: w, document: w.document, errors: [] });
      });
    } finally {
      db.pool.connect = origConnect;
      txControl.begin = origBegin;
      txControl.commit = origCommit;
      txControl.rollback = origRollback;
      feedbackStore.insertFeedback = origInsert;
      feedbackStore.findByIdempotencyKey = origDup;
      feedbackStore.insertEvent = origEvent;
      accountsRepo.readAccountId = origNick;
      feedbackServiceRepo.select_public_users = origSelectUser;
      feedbackTodo.noteComment = origTodo;
    }
  });

  // 4. #309: stock-selection-presenter 透传 totalMarketCap/Currency/Date，且 View 正确渲染亿元/亿港元
  await run('#309 stock-selection presenter preserves totalMarketCap for target portfolio table', async () => {
    const dom = new JSDOM('<!doctype html><body><div id="ss-portfolio"></div><div id="ss-candidates"></div></body>', {
      url: 'https://example.test/?main=stock-selection',
      runScripts: 'outside-only',
    });
    const w = dom.window;
    w.escapeHtml = (s) => String(s == null ? '' : s);
    w.eval(read('public/js/stock-selection.js'));
    w.eval(read('public/js/presenters/stock-selection-presenter.js'));
    assert.ok(typeof w.StockSelectionPresenter === 'object', 'Presenter 必须挂载');
    const norm = w.eval('ssNormalizeRealtimePortfolio')({
      portfolio: {
        slots: 30,
        members: [{
          instrumentId: 101,
          code: '600015.SH',
          name: '华夏银行',
          slotNo: 1,
          currentPrice: 7.21,
          priceCurrency: 'CNY',
          totalMarketCap: 106948319304.96,
          totalMarketCapCurrency: 'CNY',
          totalMarketCapDate: '2026-12-21',
          currentPb: 0.35,
        }, {
          instrumentId: 102,
          code: '00700.HK',
          name: '腾讯控股',
          slotNo: 2,
          currentPrice: 400,
          priceCurrency: 'HKD',
          totalMarketCap: 3680000000000,
          totalMarketCapCurrency: 'HKD',
          totalMarketCapDate: '2026-12-21',
          currentPb: 3.5,
        }],
      },
      candidates: [],
    });
    assert.strictEqual(norm.members[0].totalMarketCap, 106948319304.96);
    assert.strictEqual(norm.members[0].totalMarketCapCurrency, 'CNY');
    assert.strictEqual(norm.members[0].totalMarketCapDate, '2026-12-21');
    assert.strictEqual(norm.members[1].totalMarketCapCurrency, 'HKD');
    // 通过真实 View 渲染目标组合表格，断言亿元/亿港元展示与缺失破折号
    const vm = require('vm');
    const ctx = { window: w, document: w.document, escapeHtml: w.escapeHtml, fmtMoney: (n, c) => (c === 'HKD' ? 'HK$' : '¥') + Number(n).toFixed(2) };
    vm.createContext(ctx);
    vm.runInContext(read('public/js/stock-selection.js'), ctx);
    ctx.ssRenderPortfolio({ portfolio: { members: norm.members.concat([{ instrumentId: 103, code: '600000.SH', name: '浦发银行', slotNo: 3, currentPrice: 9.0, priceCurrency: 'CNY', totalMarketCap: null }]), selectedCount: 3, slots: 30, positionRatio: 1, unfilledSlots: 27, industryBreakdown: [] } });
    const pfText = w.document.getElementById('ss-portfolio').textContent;
    assert.ok(pfText.includes('1069.48 亿元'), '目标组合 A 股总市值必须渲染为 1069.48 亿元');
    assert.ok(pfText.includes('36800.00 亿港元'), '目标组合港股总市值必须渲染为 36800.00 亿港元');
    assert.ok(pfText.includes('—'), '缺失总市值必须渲染为 —');
  });

  // 5. #310: attachCandidateExtras 带 cacheKey 缓存命中后零重复 DB 查询
  await run('#310 attachCandidateExtras caches per cacheKey and avoids repeated DB scans', async () => {
    const repo = require('../repositories/stockSelectionRepository');
    const svc = require('../services/stockSelectionService');
    svc.clearCandidateExtrasCache();
    let pbCalls = 0;
    let indCalls = 0;
    const saved = {
      ind: repo.loadCandidateIndicatorAnnual,
      pb: repo.loadCandidatePbPercentiles,
      cl: repo.loadCandidateLatestCloses,
      mc: repo.loadCandidateLatestMarketCaps,
    };
    repo.loadCandidateIndicatorAnnual = async () => { indCalls++; return [{ instrument_id: 501, metric_code: 'roe', numeric_value: '9.5', period_end: '2025-12-31' }]; };
    repo.loadCandidatePbPercentiles = async () => { pbCalls++; return [{ instrument_id: 501, positive_days: 1000, at_or_below_days: 200 }]; };
    repo.loadCandidateLatestCloses = async () => [{ instrument_id: 501, close: '10.2', trade_date: '2026-12-21' }];
    repo.loadCandidateLatestMarketCaps = async () => [{ instrument_id: 501, total_market_cap: '50000000000', currency_code: 'CNY', trade_date: '2026-12-21' }];
    try {
      const a = [{ instrumentId: 501, currentPb: 0.45, detail: {} }];
      const b = [{ instrumentId: 501, currentPb: 0.45, detail: {} }];
      await svc.attachCandidateExtras(a, { market: 'CN', asOfDate: '2026-12-21', cacheKey: 'ck-310-v1' });
      await svc.attachCandidateExtras(b, { market: 'CN', asOfDate: '2026-12-21', cacheKey: 'ck-310-v1' });
      assert.strictEqual(pbCalls, 1, '相同 cacheKey 第二次不得重复扫描 10 年 PB 百分位');
      assert.strictEqual(indCalls, 1, '相同 cacheKey 第二次不得重复查询财务指标');
      assert.strictEqual(b[0].totalMarketCap, 50000000000);
      assert.strictEqual(b[0].pbPercentile, 20);
      // 换新 cacheKey 后必须重新查库（水位变更自动失效）
      await svc.attachCandidateExtras([{ instrumentId: 501, currentPb: 0.45, detail: {} }], { market: 'CN', asOfDate: '2026-12-21', cacheKey: 'ck-310-v2' });
      assert.strictEqual(pbCalls, 2, 'cacheKey 变更后必须重新计算');
    } finally {
      svc.clearCandidateExtrasCache();
      repo.loadCandidateIndicatorAnnual = saved.ind;
      repo.loadCandidatePbPercentiles = saved.pb;
      repo.loadCandidateLatestCloses = saved.cl;
      repo.loadCandidateLatestMarketCaps = saved.mc;
    }
  });

  // 6. #302/#306: accounts.js 在盘中存在 intraday_quote_pending 持仓时必须先预热并重算估值再返回
  await run('#302/#306 loadAccountWithIntradayQuotes warms stale intraday quotes and reloads valuation (with HEX64 ID)', async () => {
    const marketSvc = require('../services/market');
    const origMarkets = marketSvc.positionChangeMarketsForToday;
    const origFetch = marketSvc.fetchQuotesByCodes;
    const origToday = marketSvc.todayCN;
    const savedRoutePath = require.resolve('../routes/accounts');
    marketSvc.todayCN = () => '2026-12-22';
    marketSvc.positionChangeMarketsForToday = async () => ({ CN: true, HK: true });
    let fetchCalls = 0;
    let loadCalls = 0;
    marketSvc.fetchQuotesByCodes = async (codes) => {
      fetchCalls++;
      assert.ok(codes.includes('161226') && codes.includes('01919'));
      return {
        '161226': { price: 1.268, change: -1.63, quote_time: '2026-12-22T13:46:00+08:00', source: 'tencent' },
        '01919': { price: 17.94, change: 2.69, quote_time: '2026-12-22T13:46:01+08:00', source: 'tencent' },
      };
    };
    delete require.cache[savedRoutePath];
    const accountsRouter = require('../routes/accounts');
    try {
      const loader = async () => {
        loadCalls++;
        if (loadCalls === 1) {
          return {
            positions: [
              { code: '161226', market: 'CN', subtype: 'LOF', price: 1.289, priceKind: 'stale_close', closeConfirmationStatus: 'intraday_quote_pending', priceTradeDate: '2026-12-21' },
              { code: '01919', market: 'HK', subtype: '股票', price: 17.47, priceKind: 'stale_close', closeConfirmationStatus: 'intraday_quote_pending', priceTradeDate: '2026-12-21' },
            ],
          };
        }
        return {
          positions: [
            { code: '161226', market: 'CN', subtype: 'LOF', price: 1.268, priceKind: 'realtime', closeConfirmationStatus: null, priceTradeDate: '2026-12-22' },
            { code: '01919', market: 'HK', subtype: '股票', price: 17.94, priceKind: 'realtime', closeConfirmationStatus: null, priceTradeDate: '2026-12-22' },
          ],
        };
      };
      const out = await accountsRouter.loadAccountWithIntradayQuotes(
        { session: { user: 'tester' } },
        TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
        loader,
        { timeoutMs: 1000 }
      );
      assert.strictEqual(fetchCalls, 1, '存在 pending 持仓时必须只发一次批量行情预热');
      assert.strictEqual(loadCalls, 2, '拿到当日报价后必须重算一次统一估值');
      assert.strictEqual(out.result.positions[0].price, 1.268, 'LOF 现价必须更新为盘中实时价');
      assert.strictEqual(out.result.positions[0].priceKind, 'realtime');
      assert.strictEqual(out.result.positions[1].price, 17.94, '港股现价必须更新为盘中实时价');
      assert.ok(out.preloadedQuotes && out.preloadedQuotes.quotes['161226'], '必须返回 preloadedQuotes 供涨跌复用');

      // 热缓存（无 pending 持仓）：零额外预热、只 load 一次
      const warmOut = await accountsRouter.loadAccountWithIntradayQuotes(
        { session: { user: 'tester' } },
        TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
        async () => {
          loadCalls++;
          return { positions: [{ code: '161226', market: 'CN', subtype: 'LOF', price: 1.268, priceKind: 'realtime', closeConfirmationStatus: null, priceTradeDate: '2026-12-22' }] };
        }
      );
      assert.strictEqual(fetchCalls, 1, '热缓存命中时不得额外调用 fetchQuotesByCodes');
      assert.strictEqual(warmOut.preloadedQuotes, null);

      // 超时分支：超过 timeoutMs 后必须返回 preloadedQuotes.timedOut === true，防止 attachHoldingViewExtras 重复二次请求
      let slowFetchCalls = 0;
      marketSvc.fetchQuotesByCodes = () => new Promise(() => { slowFetchCalls++; });
      delete require.cache[savedRoutePath];
      const slowRouter = require('../routes/accounts');
      const slowOut = await slowRouter.loadAccountWithIntradayQuotes(
        { session: { user: 'tester' } },
        TOXIC_FIXTURES.HEX64_ACCOUNT_ID,
        async () => ({
          positions: [{ code: '510900', market: 'CN', subtype: 'ETF', price: 0.94, priceKind: 'stale_close', closeConfirmationStatus: 'intraday_quote_pending', priceTradeDate: '2026-12-21' }],
        }),
        { timeoutMs: 40 }
      );
      assert.strictEqual(slowFetchCalls, 1, '超时场景只发起一次预热请求');
      assert.strictEqual(slowOut.preloadedQuotes && slowOut.preloadedQuotes.timedOut, true, '超时必须标记 timedOut 阻断二次重复取数');
    } finally {
      marketSvc.positionChangeMarketsForToday = origMarkets;
      marketSvc.fetchQuotesByCodes = origFetch;
      marketSvc.todayCN = origToday;
      delete require.cache[savedRoutePath];
    }
  });

    console.log(`\nfeedback-online-301-310: ${passed} passed, ${failed} failed`);
    if (failed > 0) process.exit(1);
  })().catch(err => { console.error('UNHANDLED:', err); process.exit(1); });

'use strict';

/**
 * 线上反馈 #186–#193 定向回归测试（2026-12-04）
 * 覆盖：
 *  - #186 模拟沙盘建场预览透出市场 PE/PB、股票涨跌、后期指数/策略涨跌、可转债价格涨跌（含盲玩脱敏）
 *  - #187 知识库文章元信息与相关股票胶囊单排紧凑与溢出折叠
 *  - #188 常见指数日涨跌 15 分钟共享缓存实时化、未开盘回退前一日、手动刷新与最后数据时间标注
 *  - #189 手机端隐藏悬浮提交反馈按钮
 *  - #190 持仓页切换显示标杆持仓（Tab/下拉 + 脱敏物理删字段 + 完全标杆只读）
 *  - #191 按名称自动识别代码、港股通标识消歧、A/H 歧义多候选自选
 *  - #192 仓位对比两表状态过滤与顶部统计卡联动
 *  - #193 拆分市场列与删除重复「基金/ETF」自动迁至「ETF」及全链路兼容（含分红过滤正则）
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}\n    ${err && err.stack ? err.stack : err}`);
  }
}

(async () => {
  console.log('\n--- 线上反馈 #186–#193 定向回归 ---');

  await test('#186 模拟沙盘建场预览后端透出市场 PE/PB、个股/后期指数/可转债涨跌，前端 6 列清晰展示', () => {
    const svc = read('server/services/classroomService.js');
    assert.match(svc, /marketPeDisplay:\s*opening\.marketPeDisplay/, '应透出每轮市场 PE 展示值');
    assert.match(svc, /marketPbDisplay:\s*opening\.marketPbDisplay/, '应透出每轮市场 PB 展示值');
    assert.match(svc, /const stocks = activeAssets[\s\S]*asset\.assetType === 'stock'/, '应透出每轮股票涨跌数组');
    assert.match(svc, /const indexFunds = activeAssets[\s\S]*asset\.assetType === 'index'/, '应透出后期指数/策略涨跌数组');
    assert.match(svc, /const convertibleBonds = activeAssets[\s\S]*asset\.assetType === 'cb'/, '应透出可转债价格与涨跌数组');

    const html = read('public/classroom.html');
    assert.match(html, /市场 PE \/ PB/, '建场预览表头应包含市场 PE / PB');
    assert.match(html, /股票涨跌/, '建场预览表头应包含股票涨跌');
    assert.match(html, /后期指数 \/ 策略涨跌/, '建场预览表头应包含后期指数/策略涨跌');
    assert.match(html, /可转债价格与涨跌/, '建场预览表头应包含可转债价格与涨跌');

    const css = read('public/css/classroom.css');
    assert.match(css, /#teacher-plan-table\s*\{[^}]*width:\s*100%;/, '建场预览表必须覆盖 max-content 防止表头被推到视口外');
  });

  await test('#187 知识库文章元信息与相关股票胶囊紧凑单排、超出折叠且隔离分享页居中样式', () => {
    const css = read('public/css/knowledge.css');
    assert.match(css, /\.ks-meta\s*\{[^}]*column-gap:\s*8px;[^}]*flex-wrap:\s*nowrap;/, '.ks-meta 应紧凑单排');
    assert.match(css, /\.ks-meta\s+\.ks-entity-badges\s*\{[^}]*display:\s*inline-flex;[^}]*flex-wrap:\s*nowrap;/, '胶囊应与元信息同一排');
    assert.match(css, /\.ks-meta-toggle\s*\{/, '应定义超出折叠切换按钮样式');
    assert.match(css, /\.share-page\s+\.ks-meta\s*\{\s*justify-content:\s*center;\s*\}/, '分享页居中样式必须限定在 .share-page 作用域内');
    const js = read('public/js/knowledge.js');
    assert.match(js, /function ksSyncMetaCollapse\(metaEl\)/, '应实现单行溢出折叠与展开逻辑');
  });

  await test('#188 10 只常见指数腾讯映射完整、修复港股字母代码大小写、15 分钟缓存与手动刷新接口就绪', () => {
    const catalog = require('../domain/marketIndexCatalog');
    assert.strictEqual(catalog.MARKET_INDICES.length, 10);
    for (const item of catalog.MARKET_INDICES) {
      assert.ok(item.tencentCode, `${item.indexCode} 必须声明实测核验的 tencentCode`);
    }

    const tq = require('../services/tencentQuote');
    const parsed = tq.parseTencentQuoteText(
      'v_hkHSI="100~恒生指数~HSI~22400.080~22536.620~22461.090~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~2026/12/04 11:59:59~-136.540~-0.61~";' +
      'v_sh000985="1~中证全指~000985~4992.62~5073.81~5101.53~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261204130825~-81.19~-1.60~";' +
      'v_bj899050="62~北证50~899050~850.97~879.50~882.23~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261204130837~-28.53~-3.24~";'
    );
    assert.ok(parsed.has('hkHSI'), '港股字母指数键名必须规范化为 hkHSI 避免大小写失配');
    assert.strictEqual(parsed.get('hkHSI').price, 22400.08);
    assert.strictEqual(parsed.get('hkHSI').change, -0.61);
    assert.strictEqual(parsed.get('sh000985').price, 4992.62);
    assert.strictEqual(parsed.get('bj899050').change, -3.24);

    const svc = require('../services/marketCycleIndicesService');
    assert.strictEqual(svc.DEFAULT_INDEX_REALTIME_TTL_MS, 15 * 60 * 1000, '默认实时共享缓存 TTL 必须为 15 分钟');
    assert.strictEqual(svc.isMarketOpenedToday({ status: 'closed', time: '10:00' }), false, '休市日判定未开盘');
    assert.strictEqual(svc.isMarketOpenedToday({ status: 'open', isTradingNow: false, isAfterMarketClose: false, time: '09:10' }), false, '盘前 09:10 判定未开盘');
    assert.strictEqual(svc.isMarketOpenedToday({ status: 'open', isTradingNow: true, time: '10:05' }), true, '盘中判定已开盘');
    assert.strictEqual(svc.formatDateTimeCN('2026-12-04T13:08:39+08:00'), '2026-12-04 13:08');

    const routeSrc = read('server/routes/marketVolatility.js');
    assert.match(routeSrc, /router\.post\('\/indices\/refresh'/, '应注册受控手动刷新端点 POST /indices/refresh');
    const html = read('public/index.html');
    assert.match(html, /id="mvi-refresh-btn"/, '页面应提供手动刷新按钮');
    assert.match(html, /id="mvi-last-time"/, '页面应标注最后数据时间');
  });

  await test('#189 手机端隐藏悬浮提交反馈按钮与浮窗（与课堂页一致）', () => {
    const css = read('public/css/feedback.css');
    assert.match(css, /@media\s*\(max-width:\s*760px\)\s*\{[\s\S]*?\.fb-fab,\s*\.fb-float-panel\s*\{\s*display:\s*none\s*!important;\s*\}/);
  });

  await test('#190 持仓页标杆切换接口具备权限校验、脱敏物理删字段，前端提供 Tab 与下拉切换', () => {
    const routeSrc = read('server/routes/positionComparison.js');
    assert.match(routeSrc, /router\.get\('\/position-comparisons\/benchmarks\/:accountId\/positions',\s*requireLogin,\s*requirePermission\('benchmark\.view'\)/);
    assert.match(routeSrc, /if \(!isSemi\) \{\s*base\.quantity = p\.quantity;\s*base\.marketValue = p\.marketValue;\s*\}/, '脱敏标杆服务端不得返回 quantity 与 marketValue');
    assert.match(routeSrc, /if \(!isSemi\) \{\s*payload\.totalAsset = side\.totalAsset;\s*payload\.cash = side\.cash;\s*\}/, '脱敏标杆服务端不得返回 totalAsset 与 cash');

    const html = read('public/index.html');
    assert.match(html, /id="positions-benchmark-tabs"/);
    assert.match(html, /id="benchmark-positions-table"/);
    const viewSrc = read('public/js/position-comparison.js');
    assert.match(viewSrc, /data-pc-holdings-tab="mine"/);
    assert.match(viewSrc, /data-pc-holdings-tab="benchmark"/);
    assert.match(viewSrc, /id="pc-holdings-bench-select"/);
  });

  await test('#191 按名称自动识别代码、港股通消歧、A/H 歧义返回候选供用户自选', async () => {
    const { resolveSecurityByName } = require('../services/securityIdentity');
    const mockExecutor = async (sql) => {
      if (sql.includes('core.instruments')) {
        return {
          rows: [
            { canonical_code: '600050.SH', name: '中国联通', asset_class: 'stock', market: 'CN', raw_data: {} },
            { canonical_code: '00762.HK', name: '中国联通', asset_class: 'stock', market: 'HK', raw_data: { is_hk_connect: true } },
            { canonical_code: '01066.HK', name: '威高股份', asset_class: 'stock', market: 'HK', raw_data: { is_hk_connect: true } },
          ],
        };
      }
      return { rows: [] };
    };

    const unique = await resolveSecurityByName('威高股份', {}, mockExecutor);
    assert.strictEqual(unique.matched.code, '01066');
    assert.strictEqual(unique.matched.marketLabel, '港股');
    assert.strictEqual(unique.matched.isHkConnect, true);

    const hkDisambiguated = await resolveSecurityByName('中国联通', { hkConnect: true }, mockExecutor);
    assert.strictEqual(hkDisambiguated.matched.code, '00762', '带港股通标识时应自动消歧为港股 00762');
    assert.strictEqual(hkDisambiguated.ambiguous, false);

    const hkdDisambiguated = await resolveSecurityByName('中国联通', { currency: 'HKD' }, mockExecutor);
    assert.strictEqual(hkdDisambiguated.matched.code, '00762', '带 HKD 币种时应自动消歧为港股 00762');

    const ambiguous = await resolveSecurityByName('中国联通', {}, mockExecutor);
    assert.strictEqual(ambiguous.matched, null, '无市场线索且 A/H 重名时不得猜测');
    assert.strictEqual(ambiguous.ambiguous, true);
    assert.strictEqual(ambiguous.candidates.length, 2, '应返回 A股/港股两个候选供用户自选');

    const { cleanseImportedItems, finalizeImportedItems } = require('../services/importCleanse');
    const cleaned = cleanseImportedItems([{ kind: 'position', code: '', name: '威高股份 沪港通', cost: 3.4, quantity: 1200, currency: 'HKD', date: '2026-12-04' }]).items;
    assert.strictEqual(cleaned[0].hk_connect, true);
    assert.strictEqual(cleaned[0].market_hint, 'HK');
    assert.strictEqual(cleaned[0]._v.status, 'ok', '仅有名称时清洗阶段不提前阻断，交由名称反查处理');

    const finalizedAmbiguous = finalizeImportedItems([{ kind: 'position', code: '', name: '中国联通', cost: 5.2, quantity: 1000, date: '2026-12-04', codeCandidates: ambiguous.candidates }]);
    assert.strictEqual(finalizedAmbiguous[0]._v.status, 'blocked', '未消歧前应阻止提交并提示用户从下拉自选');
    assert.match(finalizedAmbiguous[0]._v.issues[0].message, /选择对应/);

    const html = read('public/index.html');
    assert.doesNotMatch(html, /id="trade-name"[^>]*readonly/, '#trade-name 应解除 readonly 支持输入名称自动识码');
    assert.match(html, /id="trade-name-suggest"/);
    assert.match(html, /id="modal-name-suggest"/);
  });

  await test('#192 仓位对比两表支持按状态过滤且统计卡片联动', () => {
    const viewSrc = read('public/js/position-comparison.js');
    assert.match(viewSrc, /function setStatusFilter\(status\)/);
    assert.match(viewSrc, /function setReplicateStatusFilter\(status\)/);
    assert.match(viewSrc, /data-pc-status="both"/);
    assert.match(viewSrc, /data-pc-status="benchmark_only"/);
    assert.match(viewSrc, /data-pc-status="mine_only"/);
    assert.match(viewSrc, /data-pc-rep-status="/);
  });

  await test('#193 市场列与细类拆分、删除重复「基金/ETF」及全链路（分红/估值/迁移）兼容', () => {
    const classifyCode = require('../../public/js/code-classify');
    assert.strictEqual(classifyCode('600519').subtype, '股票');
    assert.strictEqual(classifyCode('600519').marketLabel, '沪市');
    assert.strictEqual(classifyCode('00700').subtype, '股票');
    assert.strictEqual(classifyCode('00700').marketLabel, '港股');
    assert.strictEqual(classifyCode('510300').subtype, 'ETF');
    assert.strictEqual(classifyCode('510300').marketLabel, '沪市');
    assert.strictEqual(classifyCode.normalizeSubtype('基金/ETF'), 'ETF');
    assert.strictEqual(classifyCode.normalizeSubtype('港股'), '股票');
    assert.strictEqual(classifyCode.isHkMarketOrSubtype({ market: '港股', subtype: '股票' }), true);
    assert.strictEqual(classifyCode.isHkMarketOrSubtype({ market: '沪市', subtype: '股票' }), false);

    const ep = require('../services/effectivePrice');
    assert.strictEqual(ep.marketOf('00700', '股票', null, '港股'), 'HK', '新结构 (market=港股, subtype=股票) 必须判定为 HK');
    assert.strictEqual(ep.marketOf('00700', '股票', null, ''), 'HK', 'subtype=股票 不得误判港股为 CN');
    assert.strictEqual(ep.marketOf('600519', '股票', null, '沪市'), 'CN');

    const cashIncomeSrc = read('server/services/cashIncome.js');
    assert.match(cashIncomeSrc, /基金\|ETF\|LOF\|可转债\|现金/, '分红过滤正则必须包含 ETF/LOF，防止 ETF 迁名后被误当股票');
    const cashCovSrc = read('server/services/cashIncomeCoverage.js');
    assert.match(cashCovSrc, /基金\|ETF\|LOF\|可转债\|现金/, '分红覆盖正则必须包含 ETF/LOF');

    const html = read('public/index.html');
    assert.match(html, /id="trade-market"/);
    assert.match(html, /id="modal-market"/);
    assert.doesNotMatch(html, /<option[^>]*>基金\/ETF<\/option>/, '前端下拉中必须彻底删除重复的「基金/ETF」');

    const mig = read('server/db/migrations/era22PositionsMarket.js');
    assert.match(mig, /ADD COLUMN IF NOT EXISTS market TEXT DEFAULT ''/);
    assert.match(mig, /SET subtype = 'ETF'\s+WHERE subtype = '基金\/ETF'/);
  });

  console.log(`\nPASS=${passed}  FAIL=${failed}`);
  if (failed > 0) process.exit(1);
})();

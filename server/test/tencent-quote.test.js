const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { toTsCode } = require('../services/market');
const { describeTencentCode, isConvertibleBondCode, isFundEtfCode, parseQuoteTime, parseTencentQuoteText, quoteLookupKeys } = require('../services/tencentQuote');
const { evaluateBondSafety } = require('../services/bondSafety');

const fields = Array(33).fill('');
fields[1] = '示例转债';
fields[2] = '128044';
fields[3] = '101.234';
fields[30] = '20260717145959';
fields[32] = '1.25';
const parsed = parseTencentQuoteText(`v_sz128044="${fields.join('~')}";`);
const bjFields = fields.slice();
bjFields[1] = '万达轴承';
bjFields[2] = '920002';
const parsedBj = parseTencentQuoteText(`v_bj920002="${bjFields.join('~')}";`);

assert.strictEqual(toTsCode('128044'), '128044.SZ', '12x 深市转债必须映射到 .SZ');
assert.strictEqual(toTsCode('113575'), '113575.SH', '11x 沪市转债必须映射到 .SH');
assert.strictEqual(toTsCode('160719'), '160719.SZ', '16 开头 LOF 必须映射到深市');
assert.strictEqual(toTsCode('161226'), '161226.SZ', '16 开头 LOF 必须映射到深市');
assert.strictEqual(toTsCode('511880'), '511880.SH', '51 开头 ETF 必须映射到沪市');
assert.strictEqual(toTsCode('180101'), '180101.SZ', '180 开头 REITs 必须映射到深市');
assert.strictEqual(toTsCode('181001'), '181001.SZ', '181 开头商业不动产 REITs 必须映射到深市');
assert.strictEqual(toTsCode('520500'), '520500.SH', '52 开头 ETF 必须映射到沪市');
assert.strictEqual(toTsCode('189500'), '189500.SZ', '1895 开头深市跨境债必须映射到深市');
assert.strictEqual(describeTencentCode('128044').symbol, 'sz128044');
assert.strictEqual(describeTencentCode('113575.SH').symbol, 'sh113575');
assert.strictEqual(describeTencentCode('SH128044').symbol, 'sh128044', '显式市场前缀优先于代码推断');
assert.strictEqual(describeTencentCode('920002').symbol, 'bj920002', '北交所裸代码必须映射到 bj');
assert.strictEqual(describeTencentCode('920002.BJ').symbol, 'bj920002', '北交所后缀必须被识别');
assert.strictEqual(describeTencentCode('BJ920002').symbol, 'bj920002', '北交所前缀必须被识别');
assert.deepStrictEqual(quoteLookupKeys(describeTencentCode('00751.HK')), ['00751', '00751.HK']);
assert.strictEqual(isConvertibleBondCode('128044'), true);
assert.strictEqual(isFundEtfCode('160719'), true);
assert.strictEqual(isFundEtfCode('511880'), true);
assert.strictEqual(isFundEtfCode('180101'), true);
assert.strictEqual(isFundEtfCode('181001'), true);
assert.strictEqual(isFundEtfCode('520500'), true);
assert.strictEqual(isFundEtfCode('600519'), false);

const marketServiceSource = fs.readFileSync(path.join(__dirname, '..', 'services', 'market.js'), 'utf8')
    + fs.readFileSync(path.join(__dirname, '..', 'repositories', 'marketRepository.js'), 'utf8')
    + fs.readFileSync(path.join(__dirname, '..', 'repositories', 'marketRepository.js'), 'utf8');
const marketRouteSource = fs.readFileSync(path.join(__dirname, '..', 'routes', 'market.js'), 'utf8');
const tencentQuoteSource = fs.readFileSync(path.join(__dirname, '..', 'services', 'tencentQuote.js'), 'utf8');
// 第七轮把腾讯报价收进数据层：行情门面只剩业务导出，批量入口经 fetchQuotes → readRealtimeQuotes。
assert.ok(marketServiceSource.includes('fetchQuotes(stockCodes.concat(fundCodes, liveBondCodes, hkCodes), options)'), '批量行情应统一调用实时行情入口并透传缓存选项');
assert.ok(marketServiceSource.includes("readRealtimeQuotes({ codes, options })"), '实时报价必须经数据层中立入口，不再直连腾讯');
assert.ok(marketServiceSource.includes('async function fetchQuotesByCodes'), '行情服务必须提供统一批量入口');
assert.ok(/fetchQuotesByCodes\(codes,\s*\{\s*force:\s*true(?:\s*,\s*caller:\s*'route:\/api\/quotes')?\s*\}\)/.test(marketRouteSource), '手动刷新必须调用统一批量入口并绕过腾讯行情缓存');
assert.ok(!marketRouteSource.includes('ensureTsRealtime(stockCodes)'), '页面批量行情不得调用 Tushare rt_min');
assert.ok(tencentQuoteSource.includes("/\\.HK$/i.test(canonical)"), '缺少 provider 映射的港股代码必须允许按 hk##### 规则兜底');
assert.strictEqual(parsed.get('sz128044').price, 101.234);
assert.strictEqual(parsed.get('sz128044').change, 1.25);
assert.strictEqual(parsed.get('sz128044').quote_time, '2026-07-17T14:59:59+08:00');
assert.strictEqual(parsedBj.get('bj920002').market, 'bj');
assert.strictEqual(parsedBj.get('bj920002').code, '920002');
assert.strictEqual(parseQuoteTime('2026/07/17 16:08:19'), '2026-07-17T16:08:19+08:00');

const result = evaluateBondSafety([], [{
  bond_code: '128044', bond_name: '示例转债', stock_name: '示例公司',
  convert_update_date: '2026-01-01', bond_price: 101.234,
}]);
assert.strictEqual(Object.hasOwn(result.data[0], 'convert_update_date'), false, '输出表格数据不再包含最近转股更新日');

const { canonicalizeSecurityCode } = require('../services/securityIdentity');
assert.strictEqual(canonicalizeSecurityCode('510310', 'fund'), '510310.SH', '基金代码规范化必须补齐交易所后缀');
assert.strictEqual(canonicalizeSecurityCode('160719', 'fund'), '160719.SZ', 'LOF代码规范化必须补齐交易所后缀');
assert.ok(tencentQuoteSource.includes("assetClass: 'fund'"), '基金兜底写入主档不得标记为 stock');
const selectionRepoSource = fs.readFileSync(path.join(__dirname, '..', 'repositories', 'stockSelectionRepository.js'), 'utf8');
assert.ok(selectionRepoSource.includes('tencent_quote_fund_etf'), '选股候选池必须排除历史误标的基金兜底主档');

console.log('PASS=26 FAIL=0');

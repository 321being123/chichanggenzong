// 反馈 #342 / #328 回归：
// 1) #342：A 股全市场日线与「需求集合」日线合并 —— 需求来源优先、全市场补齐、同证券同日只留一行；
// 2) #328：上交所可转债公告采集关键词必须覆盖「实施“X转债”赎回暨摘牌」「实施…赎回的提示性公告」语序。
// 本文件只做纯逻辑回归（不连库），就绪检查覆盖阈值见 stock-selection-period-readiness.test.js。
'use strict';

const assert = require('assert');
const core = require('../services/convertibleBondAnalysisCore');

let checks = 0;
const ok = (condition, message) => { assert.ok(condition, message); checks += 1; };
const eq = (actual, expected, message) => { assert.strictEqual(actual, expected, message); checks += 1; };

// ---------- 一、全市场日线合并（反馈 #342） ----------
{
  // 需求集合行带优先来源（理杏仁官方），全市场 Tushare 行只补需求之外的证券。
  const demandRows = [
    { ts_code: '600519.SH', trade_date: '20261231', close: 1500.5, source_code: 'lixinger_official' },
    { ts_code: '000700.SZ', trade_date: '20261231', close: 8.8, source_code: 'lixinger_official' },
  ];
  const marketRows = [
    // 与需求行同代码（含大小写/空格变体）：不得覆盖需求来源
    { ts_code: '600519.SH', trade_date: '20261231', close: 0.01, source_code: 'tushare' },
    { ts_code: ' 000700.sz ', trade_date: '20261231', close: 1.23, source_code: 'tushare' },
    // 需求集合之外的全市场股票：必须补齐
    { ts_code: '000001.SZ', trade_date: '20261231', close: 11.2, source_code: 'tushare' },
    { ts_code: '00700.HK', trade_date: '20261231', close: 380, source_code: 'tushare' },
    // 同代码重复行只保留第一条
    { ts_code: '000001.SZ', trade_date: '20261231', close: 99.99, source_code: 'tushare' },
    // 缺代码的脏行直接丢弃
    { trade_date: '20261231', close: 5, source_code: 'tushare' },
    null,
  ];
  const merged = core.mergeStockDailyRows(demandRows, marketRows);
  eq(merged.rows.length, 4, '合并后同证券同日只留一行：2 条需求 + 2 条全市场补齐');
  eq(merged.demandCount, 2, '需求集合条数必须如实回传');
  eq(merged.marketSupplementCount, 2, '全市场补齐条数必须如实回传');
  const byCode = new Map(merged.rows.map(row => [row.ts_code.trim().toUpperCase(), row]));
  eq(byCode.get('600519.SH').source_code, 'lixinger_official', '需求行的优先来源不得被全市场行覆盖');
  eq(byCode.get('600519.SH').close, 1500.5, '需求行价格不得被全市场行覆盖');
  eq(byCode.get('000700.SZ').source_code, 'lixinger_official', '代码大小写变体也必须识别为同一证券');
  eq(byCode.get('000001.SZ').close, 11.2, '全市场补齐行必须保留首条有效数据');
  eq(byCode.get('00700.HK').close, 380, '全市场补齐不得因代码后缀不同而误判重复');

  // 全市场为空（如接口当日无返回）时需求集合原样保留，不能把已有行情清空。
  const demandOnly = core.mergeStockDailyRows(demandRows, []);
  eq(demandOnly.rows.length, 2, '全市场为空时必须保留全部需求行');
  eq(demandOnly.marketSupplementCount, 0, '全市场为空时补齐数必须为 0');

  // 需求集合为空时全市场行全部进入。
  const marketOnly = core.mergeStockDailyRows([], marketRows.filter(Boolean));
  ok(marketOnly.rows.some(row => row.ts_code === '000001.SZ'), '需求集合为空时全市场行必须保留');
}

// ---------- 二、上交所公告采集关键词覆盖「实施…赎回」语序（反馈 #328） ----------
{
  const keywords = core.UNIFIED_ANNOUNCEMENT_KEYWORDS;
  // 交易所按 keyWord 在标题上做包含匹配：用真实标题验证是否会被采集到。
  const hitByExchange = title => keywords.some(keyword => String(title).includes(keyword));
  const fengyuTitles = [
    '关于实施“风语转债”赎回暨摘牌的公告',
    '关于实施“风语转债”赎回的第一次提示性公告',
    '关于实施“风语转债”赎回的第二次提示性公告',
  ];
  fengyuTitles.forEach(title => {
    ok(hitByExchange(title), `标题「${title}」必须能被采集关键词命中（旧语序「赎回实施」命中不了）`);
  });
  // 旧关键词组合复现：确认这三条标题在旧列表下确实全部漏采（红绿破坏性依据）。
  const legacyKeywords = ['强赎', '提前赎回', '不提前赎回', '赎回实施', '赎回结果', '到期兑付', '即将到期', '停止交易', '最后交易日'];
  const legacyHit = title => legacyKeywords.some(keyword => title.includes(keyword));
  fengyuTitles.forEach(title => {
    ok(!legacyHit(title), `旧关键词不应命中「${title}」（证明本次修复针对的是真实漏采）`);
  });
  // 关键词放宽后，可转债无关的公告也必须能被业务标题过滤挡住，不能因为「赎回」两字混进业务侧。
  const unrelated = '关于回购注销部分限制性股票并减少注册资本的公告';
  ok(!hitByExchange(unrelated), '与赎回无关的公告不得被采集关键词命中');
  // 关键词去重后不能有重复项（重复会放大外部请求次数）。
  eq(new Set(keywords).size, keywords.length, '统一公告关键词不得有重复项');
}

console.log(`OK feedback-342-328-market-coverage: ${checks} 项全市场日线合并与强赎公告关键词覆盖通过`);

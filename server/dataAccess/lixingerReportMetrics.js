// 理杏仁官方财报三表指标字典（读取层）。
//
// 单一事实源是 catalog/lixingerReportMetrics.txt（官方文档抓取，随 Git 版本化），
// 代码里不再手写指标白名单，避免"请求清单"和"落库列"两处漂移。
//
// 铁律：A股（CAS）与港股（HKFRS/IFRS）科目体系不同，禁止跨准则复用。
//   例：港股现金流官方只给 7 个汇总项；A股有上百项含附注明细。
//   例：港股有"物业、厂房及设备""非国际准则净利润"，A股有"交易性金融资产""开发支出"。
//
// 本模块是纯读取：不发网络请求、不访问数据库。
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, 'catalog', 'lixingerReportMetrics.txt');
// 版本化快照：不同财报类型只能请求其对应公司接口声明的科目（2026-12-14 理杏仁 1.22.26 实测快照）。
const TYPE_FILE = path.join(__dirname, 'catalog', 'lixingerCompanyStatementTypes_20261214.txt');
const LAYOUT_FILE = path.join(__dirname, 'catalog', 'lixingerCompanyStatementLayout_20261214.txt');
const HIERARCHY_RULE_FILE = path.join(__dirname, 'catalog', 'statementHierarchyRules_20261214.txt');
const HIERARCHY_RULE_VERSION = '2026-12-14';

// 市场 → 会计准则体系（落库时用于隔离两套科目）
const MARKET_STANDARD = Object.freeze({ CN: 'CAS', HK: 'HKFRS' });
// 指标代码前缀 → 三表归属
const PREFIX_STATEMENT = Object.freeze({ bs: 'balance', ps: 'income', cfs: 'cashflow' });
const STATEMENTS = Object.freeze(['balance', 'income', 'cashflow']);
const STATEMENT_LABEL = Object.freeze({ balance: '资产负债表', income: '利润表', cashflow: '现金流量表' });
// 官方限制：stockCodes 只有一只时，metricsList 最多 128 个指标。
const MAX_METRICS_PER_REQUEST = 128;

let cache = null;

function load() {
  if (cache) return cache;
  const text = fs.readFileSync(FILE, 'utf8');
  const rows = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [market, statement, code, name] = line.split('|');
    if (!MARKET_STANDARD[market]) continue;
    const prefixStatement = PREFIX_STATEMENT[String(code || '').split('.')[0]];
    // 只收三表科目（bs/ps/cfs），且归属必须与代码前缀一致，拒绝错行。
    if (!prefixStatement || prefixStatement !== statement) continue;
    if (!/^(bs|ps|cfs)\.[a-z0-9_]+$/.test(code)) continue;
    rows.push(Object.freeze({ market, standard: MARKET_STANDARD[market], statement, code, name: name || code }));
  }
  const layouts = new Map();
  for (const raw of fs.readFileSync(LAYOUT_FILE, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [market, type, statement, code, section, prefix, heading, extra] = line.split('|');
    const key = `${market}|${type}|${statement}|${code}`;
    if (extra !== undefined || !['0', '1'].includes(heading) || layouts.has(key)) throw new Error(`财报布局字典行无效：${line}`);
    layouts.set(key, { source_section: section, source_prefix: prefix, source_heading: heading === '1' });
  }
  const hierarchyRules = new Map();
  for (const raw of fs.readFileSync(HIERARCHY_RULE_FILE, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [market, type, statement, code, groupPath, rowRole, parentCode, evidenceStatus, candidateParent, repGroup, ruleVersion, extra] = line.split('|');
    const key = `${market}|${type}|${statement}|${code}`;
    if (extra !== undefined || !groupPath || !rowRole || !evidenceStatus || !ruleVersion || hierarchyRules.has(key)) {
      throw new Error(`财报层级规则字典行无效：${line}`);
    }
    hierarchyRules.set(key, Object.freeze({
      group_path: groupPath,
      row_role: rowRole,
      parent_code: parentCode || null,
      evidence_status: evidenceStatus,
      candidate_parent: candidateParent || null,
      rep_group: repGroup || null,
      rule_version: ruleVersion,
    }));
  }
  const byType = {};
  const existing = new Set(rows.map(row => `${row.market}|${row.code}`));
  for (const raw of fs.readFileSync(TYPE_FILE, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [market, type, statement, code, name, extra] = line.split('|');
    if (!MARKET_STANDARD[market] || !/^(non_financial|bank|insurance|security|other_financial|reit)$/.test(type)
        || PREFIX_STATEMENT[String(code || '').split('.')[0]] !== statement
        || !/^(bs|ps|cfs)\.[a-z0-9_]+$/.test(code) || !name || extra !== undefined) {
      throw new Error(`财报类型字典行无效：${line}`);
    }
    const layoutKey = `${market}|${type}|${statement}|${code}`;
    const layout = layouts.get(layoutKey);
    if (!layout) throw new Error(`财报类型缺少官方布局：${layoutKey}`);
    layouts.delete(layoutKey);
    const hierarchyRule = hierarchyRules.get(layoutKey);
    if (!hierarchyRule) throw new Error(`财报类型缺少层级规则：${layoutKey}`);
    hierarchyRules.delete(layoutKey);
    const item = Object.freeze({ market, standard: MARKET_STANDARD[market], statement, code, name, ...layout, hierarchy_rule: hierarchyRule });
    const key = `${market}|${type}`;
    (byType[key] ||= []).push(item);
    if (!existing.has(`${market}|${code}`)) {
      rows.push(item);
      existing.add(`${market}|${code}`);
    }
  }
  if (layouts.size) throw new Error('财报布局存在未登记的科目');
  if (hierarchyRules.size) throw new Error('财报层级规则存在未登记的科目');
  const byMarket = {};
  for (const market of Object.keys(MARKET_STANDARD)) {
    byMarket[market] = rows.filter(row => row.market === market);
  }
  cache = { rows, byMarket, byType };
  return cache;
}

function standardOf(market) {
  const key = String(market || '').toUpperCase();
  const standard = MARKET_STANDARD[key];
  if (!standard) throw new Error(`不支持的市场：${market}`);
  return standard;
}

function metricsOf(market) {
  const key = String(market || '').toUpperCase();
  if (!MARKET_STANDARD[key]) throw new Error(`不支持的市场：${market}`);
  return load().byMarket[key];
}

function metricsByStatement(market, statement) {
  if (!STATEMENTS.includes(statement)) throw new Error(`不支持的报表：${statement}`);
  return metricsOf(market).filter(item => item.statement === statement);
}

const VALID_EXPRESSIONS = new Set(['t', 't_o', 't_y2y', 't_c2c', 'c', 'c_o', 'c_y2y', 'c_c2c']);

// 官方要求 "q.<表>.<字段>.t"：q = 季度粒度，t = 报告期累计值（与既有落库口径一致），
// 原生同比/环比与单季口径后缀为 t_y2y/t_c2c/t_o_y2y/t_o_c2c/c/c_y2y/c_c2c。
function requestCodeOf(metricCode, expression = 't') {
  if (!VALID_EXPRESSIONS.has(expression)) throw new Error(`不支持的财报表达式：${expression}`);
  return `q.${metricCode}.${expression}`;
}

// 单只股票一次最多 128 个指标，超出必须分批；返回每批的官方请求串。
function metricsOfType(market, type) {
  const key = `${String(market || '').toUpperCase()}|${String(type || '')}`;
  const metrics = load().byType[key];
  if (!metrics) throw new Error(`不支持的财报类型：${key}`);
  return metrics;
}

function requestBatchesOf(market, size = MAX_METRICS_PER_REQUEST, type = 'non_financial', expression = 't') {
  const codes = metricsOfType(market, type).map(item => requestCodeOf(item.code, expression));
  const limit = Math.max(Number(size) || MAX_METRICS_PER_REQUEST, 1);
  const batches = [];
  for (let index = 0; index < codes.length; index += limit) {
    batches.push(codes.slice(index, index + limit));
  }
  return batches;
}

function requestComparisonBatchesOf(market, size = MAX_METRICS_PER_REQUEST, type = 'non_financial', _expression = 't', kinds = STATEMENTS) {
  const mkt = String(market || '').toUpperCase();
  const singleExpr = mkt === 'HK' ? 'c_o' : 'c';
  const kindSet = new Set(kinds);
  const items = metricsOfType(market, type).filter(item => kindSet.has(item.statement));
  const codes = [];
  for (const item of items) {
    // 2026-11-24 理杏仁实测矩阵：A/H 股原生同比环比统一用 t_y2y/t_c2c（港股无 t_o_y2y），
    // 港股原币单季流用 c_o、A 股用 c，单季同比环比统一用 c_y2y/c_c2c。
    codes.push(requestCodeOf(item.code, 't_y2y'));
    codes.push(requestCodeOf(item.code, 't_c2c'));
    if (item.statement === 'income' || item.statement === 'cashflow') {
      codes.push(requestCodeOf(item.code, singleExpr));
      codes.push(requestCodeOf(item.code, 'c_y2y'));
      codes.push(requestCodeOf(item.code, 'c_c2c'));
    }
  }
  const limit = Math.max(Number(size) || MAX_METRICS_PER_REQUEST, 1);
  const batches = [];
  for (let index = 0; index < codes.length; index += limit) {
    batches.push(codes.slice(index, index + limit));
  }
  return batches;
}

// 指标代码 → 宽表列名（bs.ta → bs_ta）。
function columnOf(metricCode) {
  const name = String(metricCode || '').replace(/\./g, '_');
  if (!/^(bs|ps|cfs)_[a-z0-9_]+$/.test(name)) throw new Error(`非法指标代码：${metricCode}`);
  return name;
}

// 宽表名：fundamental.statement_<报表>_<准则小写>
// A股与港股各自一张表，列集合不同，物理隔离两套准则。
function tableNameOf(market, statement) {
  if (!STATEMENTS.includes(statement)) throw new Error(`不支持的报表：${statement}`);
  return `fundamental.statement_${statement}_${standardOf(market).toLowerCase()}`;
}

// 供调用方判断某字段是否属于三表科目，并按前缀归类。
function statementOfMetricKey(key) {
  return PREFIX_STATEMENT[String(key || '').split('.')[0]] || null;
}

function statsOf(market) {
  const rows = metricsOf(market);
  const stats = {};
  for (const statement of STATEMENTS) {
    stats[statement] = rows.filter(item => item.statement === statement).length;
  }
  stats.total = rows.length;
  return stats;
}

module.exports = {
  FILE,
  TYPE_FILE,
  LAYOUT_FILE,
  HIERARCHY_RULE_FILE,
  HIERARCHY_RULE_VERSION,
  MARKET_STANDARD,
  STATEMENTS,
  STATEMENT_LABEL,
  MAX_METRICS_PER_REQUEST,
  columnOf,
  metricsByStatement,
  metricsOf,
  metricsOfType,
  requestBatchesOf,
  requestComparisonBatchesOf,
  requestCodeOf,
  standardOf,
  statementOfMetricKey,
  statsOf,
  tableNameOf,
};

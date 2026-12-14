// 2026-12-14 理杏仁开放平台 1.22.26 财报字段更新跨层回归测试。
// 覆盖：11 类公司财报字典/批次契约、金融/REIT 核心与全量采集接缝（防 ps.oi 回归 400）、
// 港股非金融上游异常字段 bs.nclcabb 隔离、新版流动比率 bs.c_r 量纲（倍而非 %）及新旧展示结构。
'use strict';

process.env.NODE_ENV = 'test';
const assert = require('assert');
const dict = require('../dataAccess/lixingerReportMetrics');
const presentation = require('../domain/statementPresentation');
const official = require('../services/lixingerOfficial');

const DEPRECATED_CN_ALL = [
  'bs.cdfa', 'bs.claatc', 'bs.cal', 'bs.tca_tcl_r',
  'cfs.crfii', 'cfs.ncrfdossajvaou', 'cfs.ncpfbssajvaou', 'cfs.ncrfdoaajv', 'cfs.ncpfbajv',
  'cfs.ndifahftp', 'cfs.niifahftp',
];
const DEPRECATED_FINANCIAL = ['ps.oi', 'ps.oe'];
const DEPRECATED_INSURANCE = ['ps.nbii', 'ps.nbie'];
const DEPRECATED_HK_NON_FINANCIAL = [
  'bs.lcabbapbd', 'bs.cpbd', 'bs.cdfa', 'bs.dfiafvtpol', 'bs.cfiafvtpol', 'bs.cfiaac', 'bs.cfiafvtoci',
  'bs.cahfs', 'bs.claatc', 'bs.clr', 'bs.cca', 'bs.pi', 'bs.ltd', 'bs.ncpbd', 'bs.stdfl',
  'bs.dflafvtpol', 'bs.stflafvtpol', 'bs.stlcofcb', 'bs.stsn', 'bs.lcorcps', 'bs.ltlcofcb',
  'bs.sn', 'bs.ltll', 'bs.ecocb', 'bs.stcl', 'bs.nclcabb',
];

function baseOf(metric) {
  return String(metric).replace(/^q\./, '').replace(/\.(?:t(?:_o)?|t_(?:y2y|c2c)|c(?:_o)?|c_(?:y2y|c2c))$/, '');
}

async function run() {
  // 1. 字典与分批契约：全部 11 个类型均不得残留已废弃旧字段，且均须包含 1.22.26 新字段
  const cnTypes = ['non_financial', 'bank', 'insurance', 'security', 'other_financial'];
  const hkTypes = ['non_financial', 'bank', 'insurance', 'security', 'other_financial', 'reit'];

  for (const type of cnTypes) {
    const batches = dict.requestBatchesOf('CN', 128, type, 't');
    const cmpBatches = dict.requestComparisonBatchesOf('CN', 128, type, 't');
    assert.ok(batches.length > 0 && batches.every(b => b.length <= 128), `CN/${type} 分批必须 <=128`);
    assert.ok(cmpBatches.length > 0 && cmpBatches.every(b => b.length <= 128), `CN/${type} 比较分批必须 <=128`);
    const codes = new Set(batches.flat().map(baseOf));
    for (const old of DEPRECATED_CN_ALL) {
      assert.ok(!codes.has(old), `CN/${type} 不得包含已废弃旧字段 ${old}`);
    }
    assert.ok(codes.has('cfs.crfiiad'), `CN/${type} 必须包含新版 cfs.crfiiad`);
    if (type === 'non_financial') {
      for (const expected of ['bs.dfa', 'bs.laatc', 'bs.al', 'bs.c_r', 'cfs.ncrfdossaou', 'cfs.ncpfbssaou', 'ps.oi', 'ps.toi']) {
        assert.ok(codes.has(expected), `CN/non_financial 必须包含 ${expected}`);
      }
    } else {
      for (const old of DEPRECATED_FINANCIAL) {
        assert.ok(!codes.has(old), `CN/${type} 金融类型不得包含已废弃 ${old}`);
      }
      assert.ok(codes.has('ps.toi') && codes.has('ps.toe'), `CN/${type} 必须包含 ps.toi 与 ps.toe`);
    }
    if (type === 'insurance') {
      for (const old of DEPRECATED_INSURANCE) assert.ok(!codes.has(old), `CN/insurance 不得包含 ${old}`);
      assert.ok(codes.has('ps.ii') && codes.has('ps.ie'), 'CN/insurance 必须包含 ps.ii 与 ps.ie');
    }
  }

  for (const type of hkTypes) {
    const batches = dict.requestBatchesOf('HK', 128, type, 't_o');
    assert.ok(batches.length > 0 && batches.every(b => b.length <= 128), `HK/${type} 分批必须 <=128`);
    const codes = new Set(batches.flat().map(baseOf));
    assert.ok(!codes.has('bs.ecocb') && codes.has('bs.cbioei'), `HK/${type} 必须由 bs.ecocb 迁移至 bs.cbioei`);
    if (type === 'non_financial') {
      for (const old of DEPRECATED_HK_NON_FINANCIAL) {
        assert.ok(!codes.has(old), `HK/non_financial 不得包含已废弃或上游非法字段 ${old}`);
      }
      for (const expected of ['bs.lcabb', 'bs.dfa', 'bs.fiafvtpol', 'bs.fiaac', 'bs.fiafvtoci', 'bs.ahfs', 'bs.laatc', 'bs.lr', 'bs.ca', 'bs.rei', 'bs.td', 'bs.dfl', 'bs.flafvtpol', 'bs.stbp', 'bs.ostbp', 'bs.cbistbp', 'bs.snistbp', 'bs.bp', 'bs.obp', 'bs.cpsibp', 'bs.cbibp', 'bs.snibp', 'bs.ll', 'ps.oi', 'ps.toi']) {
        assert.ok(codes.has(expected), `HK/non_financial 必须包含 ${expected}`);
      }
    } else {
      assert.ok(!codes.has('ps.oi') && codes.has('ps.toi'), `HK/${type} 必须由 ps.oi 迁移至 ps.toi`);
      if (type !== 'reit') {
        assert.ok(!codes.has('ps.oe') && codes.has('ps.toe'), `HK/${type} 必须由 ps.oe 迁移至 ps.toe`);
      }
      if (type === 'insurance') {
        for (const old of DEPRECATED_INSURANCE) assert.ok(!codes.has(old), `HK/insurance 不得包含 ${old}`);
        assert.ok(codes.has('ps.ii') && codes.has('ps.ie'), 'HK/insurance 必须包含 ps.ii 与 ps.ie');
      }
    }
  }

  // 2. 真实适配器跨层回归：模拟理杏仁 1.22.26 严格校验（出现任何废弃字段直接抛 400）
  const origCallEndpoint = official.callEndpoint;
  const calls = [];
  official.callEndpoint = async (endpoint, params) => {
    calls.push({ endpoint, metricsList: params.metricsList });
    const match = /^(cn|hk)\/company\/fs\/([a-z_]+)$/.exec(endpoint);
    assert.ok(match, `非预期端点：${endpoint}`);
    const mkt = match[1].toUpperCase();
    const tbl = match[2];
    const allowed = new Set(dict.metricsOfType(mkt, tbl).map(m => m.code));
    const expr = mkt === 'HK' ? 't_o' : 't';
    // 校验无重复指标，且全部在 1.22.26 允许集内（m.* 衍生项放行）
    assert.strictEqual(new Set(params.metricsList).size, params.metricsList.length, `${endpoint} 批次内不得出现重复指标`);
    const invalid = [];
    const q = {};
    for (const fullCode of params.metricsList) {
      const m = /^q\.([a-z]+)\.([a-z0-9_]+)\.(t|t_o|t_y2y|t_c2c|c|c_o|c_y2y|c_c2c)$/.exec(fullCode);
      assert.ok(m, `非法指标表达式：${fullCode}`);
      const base = `${m[1]}.${m[2]}`;
      if (m[1] !== 'm' && !allowed.has(base)) invalid.push(fullCode);
      // 0 值边界测试：对 000563.SZ 返回 0，验证 pickFirstMetric 不把 0 当 null
      const val = params.stockCodes[0] === '000563' && base === 'ps.toi' ? 0 : 123456789;
      (q[m[1]] ||= {})[m[2]] = { [m[3]]: val };
    }
    if (invalid.length) {
      const err = new Error(`(${invalid.join(',')}) are invalid fs metrics`);
      err.status = 400;
      throw err;
    }
    return {
      rows: [{
        date: '2026-09-30', standardDate: '2026-09-30', reportDate: '2026-10-30',
        reportType: 'third_quarterly_report', stockCode: params.stockCodes[0],
        currency: mkt === 'HK' ? 'HKD' : 'CNY', q,
      }],
    };
  };

  try {
    const adapter = require('../dataAccess/adapters/lixingerDatasetAdapter');
    const sampleTargets = [
      ['600519.SH', 'non_financial', 'CN'],
      ['600036.SH', 'bank', 'CN'],
      ['601318.SH', 'insurance', 'CN'],
      ['600030.SH', 'security', 'CN'],
      ['000563.SZ', 'other_financial', 'CN'],
      ['00700.HK', 'non_financial', 'HK'],
      ['00005.HK', 'bank', 'HK'],
      ['01299.HK', 'insurance', 'HK'],
      ['06030.HK', 'security', 'HK'],
      ['00388.HK', 'other_financial', 'HK'],
      ['00823.HK', 'reit', 'HK'],
    ];

    for (const [tsCode, fsTableType, market] of sampleTargets) {
      for (const profile of ['selection_core', 'full']) {
        calls.length = 0;
        const res = await adapter.resolveFinancialReports({
          tsCode, startDate: '2026-01-01', endDate: '2026-12-14',
          kinds: ['income', 'balance', 'cashflow', 'indicator'],
          options: { fsTableType, profile, skipNativeComparisons: true },
        });
        assert.ok(res && res.income.length === 1, `${tsCode} (${fsTableType}/${profile}) 必须成功解析利润表`);
        const expectedRev = tsCode === '000563.SZ' ? 0 : 123456789;
        assert.strictEqual(res.income[0].revenue, expectedRev, `${tsCode} (${fsTableType}/${profile}) 标准 revenue 必须正确取值（含 0 边界）`);
        assert.strictEqual(res.income[0].total_revenue, expectedRev, `${tsCode} (${fsTableType}/${profile}) 标准 total_revenue 必须正确取值`);
        const allSent = calls.flatMap(c => c.metricsList).map(baseOf);
        if (fsTableType !== 'non_financial') {
          assert.ok(!allSent.includes('ps.oi'), `${tsCode} (${fsTableType}/${profile}) 严禁再发 ps.oi`);
          assert.ok(allSent.includes('ps.toi'), `${tsCode} (${fsTableType}/${profile}) 必须发 ps.toi`);
        }
        if (market === 'HK' && fsTableType === 'non_financial') {
          assert.ok(!allSent.includes('bs.nclcabb'), 'HK/non_financial 严禁发上游未注册的 bs.nclcabb');
        }
      }
    }
  } finally {
    official.callEndpoint = origCallEndpoint;
  }

  // 3. 展示层与量纲守卫回归：bs.c_r 必须按「倍」(multiple) 处理，严禁按「率」误乘 100
  const cnNfBalance = dict.metricsOfType('CN', 'non_financial').filter(m => m.statement === 'balance');
  const crPres = presentation.presentationOf(cnNfBalance, 'balance', 'CNY').find(f => f.code === 'bs.c_r');
  assert.ok(crPres, 'CN/non_financial 资产负债表必须包含 bs.c_r');
  assert.strictEqual(crPres.measure_type, 'multiple', 'bs.c_r（流动比率）必须是 multiple 而非 percent');
  assert.strictEqual(crPres.unit, '倍', 'bs.c_r 展示单位必须是「倍」');
  assert.strictEqual(presentation.normalizeMetricValue(1.85, crPres, 'CNY'), 1.85, 'bs.c_r 数值不得乘 100');

  // 新版投资收益现金流 cfs.crfiiad 归属投资活动现金流入分组（且无 source_section 时仍能通过 CASHFLOW_SECTIONS 归入投资活动现金流）
  const cnNfCashflow = dict.metricsOfType('CN', 'non_financial').filter(m => m.statement === 'cashflow');
  const crfiiadMetric = cnNfCashflow.find(m => m.code === 'cfs.crfiiad');
  assert.ok(crfiiadMetric && crfiiadMetric.hierarchy_rule, 'CN/non_financial 现金流量表必须包含 cfs.crfiiad');
  assert.strictEqual(crfiiadMetric.hierarchy_rule.group_path, '投资活动现金流 › 现金流入', 'cfs.crfiiad 必须归属投资活动现金流入分组');
  const fallbackPres = presentation.presentationOf([{ code: 'cfs.crfiiad', name: '收到的利息和股利' }], 'cashflow', 'CNY')[0];
  assert.strictEqual(fallbackPres.section, '投资活动现金流', 'cfs.crfiiad 即使不含 source_section 与「投资」字样也必须归属投资活动现金流');

  console.log('lixinger-fs-update-20261214.test.js 全部通过');
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});

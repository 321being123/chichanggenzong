#!/usr/bin/env node
// Lazy 明细内存反例：N 只淘汰股 × 11 年完整年度事实 × K 个缓存键。
//
// 用于验证「淘汰股必须复用现行裁剪，不能把 annual.years 留在 lazy 缓存」。
// 相对断言：lazy 常驻 heap 不得比 eager 高 10% 以上；不做绝对 RSS 断言。
//
// 用法：node --expose-gc server/scripts/benchmarkLazyDetailSynthetic.js --rows=2000 --keys=20
'use strict';

require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });
const service = require('../services/stockSelectionService');

function arg(name, fallback) {
  const prefix = `--${name}=`;
  const found = process.argv.slice(2).find(item => item.startsWith(prefix));
  return found ? Number(found.slice(prefix.length)) : fallback;
}

function years() {
  const list = [];
  for (let index = 0; index < 11; index += 1) {
    list.push({
      year: 2014 + index,
      profit: 100000000 + index,
      profitCurrency: 'CNY',
      dividend: 1000000 + index,
      dividendKnown: true,
      dividendCurrencies: ['CNY'],
      dividendCurrencyUnknown: false,
      complete: true,
      sourceVersion: `v-${2014 + index}`,
      dividendBasis: 'annual_implemented_amount',
    });
  }
  return list;
}

function buildComputed(rows) {
  const sharedYears = years();
  const evaluated = [];
  for (let index = 0; index < rows; index += 1) {
    evaluated.push({
      instrumentId: index + 1,
      companyId: index + 1,
      code: `SYN${index}`,
      name: '合成淘汰股',
      filterStatus: 'FAIL',
      rankReady: false,
      rules: {},
      exclusionReasons: [],
      detail: {
        price: 1,
        annual: { latestYear: 2024, years: sharedYears, currency: 'CNY', listingYear: 2010, sourceGapYears: [] },
      },
    });
  }
  return { evaluated, ranked: [], anomalyById: {} };
}

function measure(computed, keys, lazy) {
  global.gc();
  const before = process.memoryUsage().heapUsed;
  const retained = [];
  for (let index = 0; index < keys; index += 1) {
    retained.push(service.projectionRowsOfComputed(computed, { lazyDetail: lazy }));
  }
  global.gc();
  const after = process.memoryUsage().heapUsed;
  const sample = retained[0][0];
  return {
    heapDeltaMb: Math.round((after - before) / 1048576 * 10) / 10,
    rows: retained[0].length,
    trimmedYears: sample.detail && sample.detail.annual ? sample.detail.annual.years.length : null,
    yearsDigestPresent: !!(sample.detail && sample.detail.annual && sample.detail.annual.yearsDigest),
  };
}

function main() {
  if (typeof global.gc !== 'function') {
    throw new Error('必须使用 node --expose-gc 运行，否则 heap 数值不可作为证据');
  }
  const rows = Math.max(arg('rows', 2000), 1);
  const keys = Math.max(arg('keys', 20), 1);
  const computed = buildComputed(rows);
  const eager = measure(computed, keys, false);
  const lazy = measure(computed, keys, true);
  const ratio = eager.heapDeltaMb > 0 ? lazy.heapDeltaMb / eager.heapDeltaMb : null;
  const report = {
    scenario: 'synthetic-eliminated-with-full-annual-years',
    rows,
    keys,
    eager,
    lazy,
    lazyToEagerRatio: ratio === null ? null : Math.round(ratio * 1000) / 1000,
    gate: 'lazy heap 不得高于 eager 的 1.1 倍；淘汰行必须已裁剪 annual.years 并保留 yearsDigest',
    passed: eager.trimmedYears === 0 && lazy.trimmedYears === 0 && lazy.yearsDigestPresent
      && (ratio === null || ratio <= 1.1),
  };
  console.log(JSON.stringify(report, null, 2));
  if (!report.passed) process.exitCode = 2;
}

main();

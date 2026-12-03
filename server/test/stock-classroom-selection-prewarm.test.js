'use strict';

// 模拟股市真实选股与候选预热专项验收回归（覆盖 AC-01～AC-06 及冷/热/补齐首读/确认复算耗时实测）
process.env.NODE_ENV = 'test';

const assert = require('assert');
const crypto = require('crypto');
const path = require('path');
const { Client } = require('pg');
try { require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') }); } catch (_) { /* ignore */ }

const { createMigratedDatabase } = require('./helpers/migrated-database');
const { testDatabaseConfig } = require('./lib/testDatabase');

function p95(values) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[idx];
}

function makeWeekdayDates(startYear, endYear) {
  const out = [];
  const d = new Date(Date.UTC(startYear, 0, 1));
  const end = new Date(Date.UTC(endYear, 11, 31));
  while (d <= end) {
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) {
      out.push(d.toISOString().slice(0, 10));
    }
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

async function run() {
  const dbName = 'portfolio_test_cr_prewarm_' + crypto.randomBytes(4).toString('hex');
  const admin = new Client({ ...testDatabaseConfig(), connectionTimeoutMillis: 10000 });
  await admin.connect();
  let pool;

  const tag = `ac_${Date.now().toString().slice(-6)}`;
  const prefix = `68${Date.now().toString().slice(-2)}`;
  const teacherUser = { username: 'admin', role: 'admin', subject_identity: `subj_${tag}_teacher` };

  const createdIndIds = [];
  const createdCompIds = [];
  const createdInstIds = [];
  const createdClassroomIds = [];
  const createdPreviewIds = [];
  const createdCbInstIds = [];

  try {
    await createMigratedDatabase(admin, dbName);
    pool = require('../db/connection').pool;
    const classroomRepo = require('../repositories/classroomRepository');
    const precheckService = require('../services/classroomPrecheckService');
    const classroomService = require('../services/classroomService');
    const marketDatasets = require('../dataAccess/marketDatasets');
    const referenceDatasets = require('../dataAccess/referenceDatasets');
    const lixingerOfficial = require('../services/lixingerOfficial');
    const lixingerAdapter = require('../dataAccess/adapters/lixingerDatasetAdapter');
    const prewarmCli = require('../scripts/prewarmClassroomCandidates');
    // =========================================================================
    // Part A: 纯函数与适配层验收（AC-03 停牌证据/回溯/复牌起算 + AC-04 金融股分流/切片）
    // =========================================================================
    console.log('--- AC-03: 停牌证据、四类拒因、250日锁仓回溯与首轮复牌起算 ---');
    const year2010Dates = makeWeekdayDates(2010, 2010);
    const year2011Dates = makeWeekdayDates(2011, 2011);
    const year2009DecDates = makeWeekdayDates(2009, 2009).filter((d) => d >= '2009-12-01');
    const all2009To2011 = [...year2009DecDates, ...year2010Dates, ...year2011Dates];

    // 统一 250 交易日回溯起点早于前一年 12 月
    const lb = precheckService.resolveClassroomLookbackWindow({
      startYear: 2011,
      totalRounds: 15,
      sseOpenDates: [...all2009To2011, ...makeWeekdayDates(2012, 2025)],
    });
    assert.strictEqual(lb.preWindowTradeDates.length, 250);
    assert.ok(lb.lookbackStartDate < '2010-12-01', `统一 250 日回溯起点应早于 2010-12-01，实际=${lb.lookbackStartDate}`);

    // AC-03 ① 绿灯精确命中
    {
      const barMap = new Map([
        [year2011Dates[0], { close: '10', adj_factor: '1.0' }],
        [year2011Dates[year2011Dates.length - 1], { close: '12', adj_factor: '1.0' }],
      ]);
      const valMap = new Map([
        [year2011Dates[0], { pe_ttm: '15', pb: '2.0', total_market_cap: '50000000000' }],
      ]);
      const cov = precheckService.resolveYearStockCoverage({
        year: 2011,
        yearTradeDates: year2011Dates,
        preYearOpenTradeDates: lb.preWindowTradeDates,
        isFirstRound: true,
        barByDate: barMap,
        valByDate: valMap,
        suspendDates: new Set(),
      });
      assert.strictEqual(cov.status, 'green');
      assert.strictEqual(cov.returnRate, 0.2);
    }

    // AC-03 ② 行情缺口被误判为停牌反例：年内有成交、前后有行情，但无 suspend_type='S' -> 必判红灯报行情断档
    {
      const barMap = new Map([
        [year2010Dates[year2010Dates.length - 1], { close: '10', adj_factor: '1.0' }],
        [year2011Dates[2], { close: '10.5', adj_factor: '1.0' }],
        [year2011Dates[year2011Dates.length - 1], { close: '12', adj_factor: '1.0' }],
      ]);
      const valMap = new Map([
        [year2010Dates[year2010Dates.length - 1], { pe_ttm: '15', pb: '2.0', total_market_cap: '50000000000' }],
      ]);
      const covNoEvidence = precheckService.resolveYearStockCoverage({
        year: 2011,
        yearTradeDates: year2011Dates,
        preYearOpenTradeDates: lb.preWindowTradeDates,
        isFirstRound: true,
        barByDate: barMap,
        valByDate: valMap,
        suspendDates: new Set(),
      });
      assert.strictEqual(covNoEvidence.status, 'red', '无停牌记录不得按停牌放行');
      assert.strictEqual(covNoEvidence.reasonCode, 'missing_bar_gap');
      assert.ok(covNoEvidence.reason.includes('行情断档'));

      // 中间断档无 'S'（首日有 'S'，次日无成交且无 'S'） -> 必报停牌证据不足
      const covPartialEvidence = precheckService.resolveYearStockCoverage({
        year: 2011,
        yearTradeDates: year2011Dates,
        preYearOpenTradeDates: lb.preWindowTradeDates,
        isFirstRound: true,
        barByDate: barMap,
        valByDate: valMap,
        suspendDates: new Set([year2011Dates[0]]),
      });
      assert.strictEqual(covPartialEvidence.status, 'red');
      assert.strictEqual(covPartialEvidence.reasonCode, 'insufficient_suspension_evidence');
      assert.ok(covPartialEvidence.reason.includes('停牌证据不足'));
    }

    // AC-03 ③ 锁仓价早于前一年 12 月正例（2010-10-15 停牌前最后成交，连续 'S' 至 2011-02-15 复牌）
    {
      const lockInDate = year2010Dates.find((d) => d >= '2010-10-15');
      const resumeDate = year2011Dates.find((d) => d >= '2011-02-15');
      const suspSet = new Set(
        all2009To2011.filter((d) => d > lockInDate && d < resumeDate)
      );
      const barMap = new Map([
        [lockInDate, { close: '20', adj_factor: '1.0' }],
        [resumeDate, { close: '24', adj_factor: '1.0' }],
        [year2011Dates[year2011Dates.length - 1], { close: '30', adj_factor: '1.0' }],
      ]);
      const valMap = new Map([
        [lockInDate, { pe_ttm: '18', pb: '2.5', total_market_cap: '80000000000' }],
      ]);
      const covLock = precheckService.resolveYearStockCoverage({
        year: 2011,
        yearTradeDates: year2011Dates,
        preYearOpenTradeDates: lb.preWindowTradeDates,
        isFirstRound: true,
        listDate: '2005-01-01',
        barByDate: barMap,
        valByDate: valMap,
        suspendDates: suspSet,
      });
      assert.strictEqual(covLock.status, 'yellow_long_suspension');
      assert.strictEqual(covLock.startAdopted, lockInDate, '锁仓价应准确回溯至 2010-10');
      assert.strictEqual(covLock.valAdopted, lockInDate);
      assert.strictEqual(covLock.returnBasis, 'lock_in_price');
      assert.strictEqual(covLock.returnRate, 0.5);
    }

    // AC-03 ④ 首轮采用复牌首日正例：明确标为「从复牌日起算」并记录取价日与估值日
    {
      const resumeDate = year2011Dates.find((d) => d >= '2011-03-10');
      const suspSet = new Set(year2011Dates.filter((d) => d < resumeDate));
      const barMap = new Map([
        [resumeDate, { close: '10', adj_factor: '1.0' }],
        [year2011Dates[year2011Dates.length - 1], { close: '13', adj_factor: '1.0' }],
      ]);
      const valMap = new Map([
        [resumeDate, { pe_ttm: '22', pb: '3.1', total_market_cap: '30000000000' }],
      ]);
      const covResume = precheckService.resolveYearStockCoverage({
        year: 2011,
        yearTradeDates: year2011Dates,
        preYearOpenTradeDates: lb.preWindowTradeDates,
        isFirstRound: true,
        listDate: year2011Dates[0],
        barByDate: barMap,
        valByDate: valMap,
        suspendDates: suspSet,
      });
      assert.strictEqual(covResume.status, 'yellow_long_suspension');
      assert.strictEqual(covResume.returnBasis, 'from_resumption_date');
      assert.strictEqual(covResume.returnIntervalLabel, '从复牌日起算');
      assert.strictEqual(covResume.startAdopted, resumeDate);
      assert.strictEqual(covResume.valAdopted, resumeDate);
      assert.strictEqual(covResume.returnRate, 0.3);
    }

    // AC-03 ⑤ 复权缺失与期初估值缺失独立归因
    {
      const barNoAdj = new Map([
        [year2011Dates[0], { close: '10', adj_factor: null }],
        [year2011Dates[year2011Dates.length - 1], { close: '12', adj_factor: '1.0' }],
      ]);
      const valOk = new Map([
        [year2011Dates[0], { pe_ttm: '15', pb: '2.0', total_market_cap: '50000000000' }],
      ]);
      const covNoAdj = precheckService.resolveYearStockCoverage({
        year: 2011, yearTradeDates: year2011Dates, barByDate: barNoAdj, valByDate: valOk, suspendDates: new Set(),
      });
      assert.strictEqual(covNoAdj.status, 'red');
      assert.strictEqual(covNoAdj.reasonCode, 'missing_adj_factor');

      const barOk = new Map([
        [year2011Dates[0], { close: '10', adj_factor: '1.0' }],
        [year2011Dates[year2011Dates.length - 1], { close: '12', adj_factor: '1.0' }],
      ]);
      const covNoVal = precheckService.resolveYearStockCoverage({
        year: 2011, yearTradeDates: year2011Dates, barByDate: barOk, valByDate: new Map(), suspendDates: new Set(),
      });
      assert.strictEqual(covNoVal.status, 'red');
      assert.strictEqual(covNoVal.reasonCode, 'missing_valuation');
    }
    console.log('  ✓ AC-03 全部 6 项停牌与归因用例通过');

    console.log('--- AC-04: A 股金融股区间估值五端点分流 & Tushare ≤8 年分段 ---');
    {
      const chunks = marketDatasets.tushareRangeChunks('2009-12-18', '2025-12-31');
      assert.ok(chunks.length >= 2, '16 年区间应切片为至少 2 段');
      assert.strictEqual(chunks[0][0], '20091218');
      assert.strictEqual(chunks[chunks.length - 1][1], '20251231');
      for (const [s, e] of chunks) {
        assert.ok(Number(e.slice(0, 4)) - Number(s.slice(0, 4)) + 1 <= 8, '单段不得超过 8 年');
      }

      const origCallEndpoint = lixingerOfficial.callEndpoint;
      const calledEndpoints = [];
      lixingerOfficial.callEndpoint = async (endpoint, params) => {
        calledEndpoints.push({ endpoint, code: params.stockCodes && params.stockCodes[0] });
        return {
          rows: [{ stockCode: params.stockCodes[0], date: params.startDate, pe_ttm: 8, pb: 0.9, dyr: 0.04, mc: 1e12, cmc: 9e11 }],
        };
      };
      try {
        // 重新绑定适配器引用检查（使用已导出的 cnFundamentalEndpointOf 与 resolveValuationSeriesDetailed）
        assert.strictEqual(lixingerAdapter.cnFundamentalEndpointOf('bank'), 'cn/company/fundamental/bank');
        assert.strictEqual(lixingerAdapter.cnFundamentalEndpointOf('insurance'), 'cn/company/fundamental/insurance');
        assert.strictEqual(lixingerAdapter.cnFundamentalEndpointOf('security'), 'cn/company/fundamental/security');
        assert.strictEqual(lixingerAdapter.cnFundamentalEndpointOf('other_financial'), 'cn/company/fundamental/other_financial');
        assert.strictEqual(lixingerAdapter.cnFundamentalEndpointOf('non_financial'), 'cn/company/fundamental/non_financial');
      } finally {
        lixingerOfficial.callEndpoint = origCallEndpoint;
      }

      // 通过独立的适配器模块重载验证实际 callEndpoint 分流
      const origCache = require.cache[require.resolve('../dataAccess/adapters/lixingerDatasetAdapter')];
      const origOfficialMod = require.cache[require.resolve('../services/lixingerOfficial')];
      const captured = [];
      const mockOfficial = {
        ...lixingerOfficial,
        callEndpoint: async (endpoint, params) => {
          captured.push({ endpoint, stockCode: params.stockCodes[0] });
          return {
            rows: [{ stockCode: params.stockCodes[0], date: params.startDate, pe_ttm: 8, pb: 0.9, dyr: 0.04, mc: 1e12, cmc: 9e11 }],
          };
        },
      };
      delete require.cache[require.resolve('../dataAccess/adapters/lixingerDatasetAdapter')];
      require.cache[require.resolve('../services/lixingerOfficial')] = {
        ...origOfficialMod,
        exports: mockOfficial,
      };
      try {
        const freshAdapter = require('../dataAccess/adapters/lixingerDatasetAdapter');
        await freshAdapter.resolveValuationSeriesDetailed({
          codes: ['601398.SH', '601318.SH', '600030.SH', '000001.SZ', '600519.SH'],
          startDate: '2020-01-01',
          endDate: '2025-12-31',
          options: {
            fsTableTypes: {
              '601398.SH': 'bank',
              '601318.SH': 'insurance',
              '600030.SH': 'security',
              '000001.SZ': 'other_financial',
              '600519.SH': 'non_financial',
            },
          },
        });
        const map = Object.fromEntries(captured.map((x) => [x.stockCode, x.endpoint]));
        assert.strictEqual(map['601398'], 'cn/company/fundamental/bank');
        assert.strictEqual(map['601318'], 'cn/company/fundamental/insurance');
        assert.strictEqual(map['600030'], 'cn/company/fundamental/security');
        assert.strictEqual(map['000001'], 'cn/company/fundamental/other_financial');
        assert.strictEqual(map['600519'], 'cn/company/fundamental/non_financial');
      } finally {
        require.cache[require.resolve('../services/lixingerOfficial')] = origOfficialMod;
        require.cache[require.resolve('../dataAccess/adapters/lixingerDatasetAdapter')] = origCache;
      }
    }
    console.log('  ✓ AC-04 金融五端点分流与 Tushare ≤8 年切片通过');

    // =========================================================================
    // Part B: 隔离 PostgreSQL 全链路验收（AC-01、AC-02、AC-05、AC-06 + 性能实测）
    // =========================================================================
    console.log('--- 准备隔离库冷库基线数据（2011–2025 公共门禁 + 6 个一级行业主档，0 行早期行情）---');

    // 清掉隔离库旧的 2011–2025 样本冲突（仅针对我们新建的行业与证券，同时确保 SSE 日历覆盖 2011–2025 + 2010-12）
    const { rows: taxRows } = await pool.query(
      `INSERT INTO core.industry_taxonomies (taxonomy_code, taxonomy_name, version)
       VALUES ('SW2021', '申万行业分类2021', '2021')
       ON CONFLICT (taxonomy_code) DO UPDATE SET taxonomy_name = EXCLUDED.taxonomy_name
       RETURNING taxonomy_id`
    );
    const taxonomyId = taxRows[0].taxonomy_id;

    // 写入 2010-12 + 2011–2025 完整 SSE 交易日历（故意不写 2009-12..2010-11，用于测试 A10 自动前置补齐 250 日历！）
    await pool.query(`DELETE FROM market.trade_calendar WHERE exchange = 'SSE' AND trade_date >= '2009-01-01'::date AND trade_date <= '2010-11-30'::date`);
    const calInitDates = [...year2010Dates.filter((d) => d >= '2010-12-01'), ...makeWeekdayDates(2011, 2025)];
    await pool.query(
      `INSERT INTO market.trade_calendar (exchange, trade_date, is_open, source_code)
       SELECT 'SSE', d::date, TRUE, 'test'
       FROM unnest($1::text[]) AS d
       ON CONFLICT (exchange, trade_date) DO UPDATE SET is_open = TRUE`,
      [calInitDates]
    );
    // 补充周末休市行，保证 calSummaryRows 无缺失自然日
    await pool.query(
      `INSERT INTO market.trade_calendar (exchange, trade_date, is_open, source_code)
       SELECT 'SSE', d::date, FALSE, 'test'
       FROM generate_series('2011-01-01'::date, '2025-12-31'::date, interval '1 day') d
       WHERE EXTRACT(ISODOW FROM d) IN (6, 7)
       ON CONFLICT (exchange, trade_date) DO NOTHING`
    );

    // 写入 CBA00601 2011–2025 国债财富净值
    const openByYear = new Map();
    for (const d of calInitDates) {
      const y = Number(d.slice(0, 4));
      if (!openByYear.has(y)) openByYear.set(y, []);
      openByYear.get(y).push(d);
    }
    const { rows: srcRows } = await pool.query(`SELECT source_code, source_id FROM ops.data_sources`);
    const srcMap = Object.fromEntries(srcRows.map((r) => [r.source_code, r.source_id]));
    const lixSourceId = srcMap.lixinger_official || srcMap.tushare;
    const tsSourceId = srcMap.tushare || lixSourceId;

    for (let yr = 2011; yr <= 2025; yr++) {
      const yDates = openByYear.get(yr);
      const startD = yDates[0];
      const endD = yDates[yDates.length - 1];
      const baseVal = 100 + (yr - 2011) * 4;
      await pool.query(
        `INSERT INTO market.index_valuation_history (index_code, valuation_method, source_code, trade_date, close)
         VALUES ('CBA00601', 'total_return', 'chinabond', $1::date, $2), ('CBA00601', 'total_return', 'chinabond', $3::date, $4)
         ON CONFLICT DO NOTHING`,
        [startD, baseVal, endD, baseVal * 1.04]
      );
    }

    // 确保 9 格可转债校准样本齐全
    const tenors = [{ name: 'short', rem: 1.0 }, { name: 'mid', rem: 3.0 }, { name: 'long', rem: 5.0 }];
    const moneyness = [{ name: 'otm', cv: 80 }, { name: 'atm', cv: 102 }, { name: 'itm', cv: 130 }];
    let cbIdx = 0;
    for (const t of tenors) {
      for (const m of moneyness) {
        cbIdx++;
        const cbCode = `11980${cbIdx}.SH`;
        const { rows: cbi } = await pool.query(
          `INSERT INTO core.instruments (canonical_code, name, asset_class, market, exchange_code, currency_code, status)
           VALUES ($1, $2, 'convertible_bond', 'CN', 'SSE', 'CNY', 'active') RETURNING instrument_id`,
          [cbCode, `测试转债${tag}_${cbIdx}`]
        );
        const cbInstId = cbi[0].instrument_id;
        createdCbInstIds.push(cbInstId);
        await pool.query(
          `INSERT INTO market.convertible_bond_daily_metrics (instrument_id, trade_date, conversion_value, conversion_premium_pct, bond_premium_pct, source_id, raw_payload)
           VALUES ($1, '2025-12-31'::date, $2, 22.5, 8.5, $3, $4::jsonb)
           ON CONFLICT DO NOTHING`,
          [cbInstId, m.cv, tsSourceId, JSON.stringify({ remain_years: t.rem })]
        );
      }
    }

    // 创建 6 个 SW2021 一级行业（前 4 个用于补齐和扩充到 6 只，后 2 个保持 pending_backfill）
    // 前 4 个行业每个放 8 只主档：6 只正常可补股 + 1 只无数据废股 + 1 只 ST 股
    // 后 2 个行业每个放 4 只主档（均不补齐 -> 保持 pending_backfill）
    const indNames = [`银行_${tag}`, `食品_${tag}`, `医药_${tag}`, `电力_${tag}`, `待补钢铁_${tag}`, `待补煤炭_${tag}`];
    const indMeta = [];
    let seq = 0;
    for (let i = 0; i < indNames.length; i++) {
      const indCode = `SW_${tag}_${i + 1}`;
      const { rows: nr } = await pool.query(
        `INSERT INTO core.industry_nodes (taxonomy_id, industry_code, industry_name, level)
         VALUES ($1, $2, $3, 1) RETURNING industry_node_id`,
        [taxonomyId, indCode, indNames[i]]
      );
      const indNodeId = nr[0].industry_node_id;
      createdIndIds.push(indNodeId);

      const stockCount = i < 4 ? 8 : 4;
      const stocks = [];
      for (let j = 0; j < stockCount; j++) {
        seq++;
        const code = `${prefix}${String(seq).padStart(2, '0')}.SH`;
        const isSt = i < 4 && j === 7;
        const isBroken = i < 4 && j === 0; // 把废股排在第一位（靠高市值优先试到它，验证 A10 自动跳过替补！）
        const name = isSt ? `ST风险股_${tag}_${i}` : (isBroken ? `空数废股_${tag}_${i}` : `优质股_${tag}_${i}_${j}`);
        const { rows: cr } = await pool.query(
          `INSERT INTO core.companies (legal_name, short_name, country_code) VALUES ($1, $2, 'CN') RETURNING company_id`,
          [name, code]
        );
        const compId = cr[0].company_id;
        createdCompIds.push(compId);
        const { rows: ir } = await pool.query(
          `INSERT INTO core.instruments (canonical_code, name, asset_class, market, exchange_code, currency_code, list_date, status)
           VALUES ($1, $2, 'stock', 'CN', 'SSE', 'CNY', '2008-06-01'::date, 'active') RETURNING instrument_id`,
          [code, name]
        );
        const instId = ir[0].instrument_id;
        createdInstIds.push(instId);
        await pool.query(
          `INSERT INTO core.company_instruments (company_id, instrument_id, relation_type) VALUES ($1, $2, 'issued_by')`,
          [compId, instId]
        );
        await pool.query(
          `INSERT INTO core.company_industry_memberships (company_id, industry_node_id, source_id, is_current) VALUES ($1, $2, $3, TRUE)`,
          [compId, indNodeId, tsSourceId]
        );
        // 写入 2025-12-31 市值用于验证龙头市值排序（注意 2011–2024 仍完全为空 -> 冷库）
        if (!isSt) {
          const mcap = isBroken ? 9e11 : (6e11 - j * 5e10);
          await pool.query(
            `INSERT INTO market.daily_valuations (instrument_id, trade_date, source_id, total_market_cap, pe_ttm, pb)
             VALUES ($1, '2025-12-31'::date, $2, $3, 12, 1.5)`,
            [instId, lixSourceId, mcap]
          );
        }
        stocks.push({ instId, code, name, isSt, isBroken });
      }
      indMeta.push({ indNodeId, indCode, indName: indNames[i], stocks });
    }

    // 监视外部数据层：确认教师路径外采次数严格为 0
    let teacherExternalCalls = 0;
    const origDs = {
      readStockDailySeries: marketDatasets.readStockDailySeries,
      readAdjustmentFactorSeries: marketDatasets.readAdjustmentFactorSeries,
      readStockValuationHistory: marketDatasets.readStockValuationHistory,
      readCnCompanyProfiles: marketDatasets.readCnCompanyProfiles,
      readSuspensions: referenceDatasets.readSuspensions,
      readTradingCalendar: referenceDatasets.readTradingCalendar,
    };
    const countExternal = (fn) => async (...args) => { teacherExternalCalls++; return fn(...args); };
    marketDatasets.readStockDailySeries = countExternal(origDs.readStockDailySeries);
    marketDatasets.readAdjustmentFactorSeries = countExternal(origDs.readAdjustmentFactorSeries);
    marketDatasets.readStockValuationHistory = countExternal(origDs.readStockValuationHistory);
    marketDatasets.readCnCompanyProfiles = countExternal(origDs.readCnCompanyProfiles);
    referenceDatasets.readSuspensions = countExternal(origDs.readSuspensions);
    referenceDatasets.readTradingCalendar = countExternal(origDs.readTradingCalendar);

    try {
      // =======================================================================
      // AC-01: 冷库教师只读提示缺口（外采 0 次） -> A10 补齐 -> 教师重新抽样（外采 0 次）
      // =======================================================================
      console.log('--- AC-01: 冷库教师只读提示缺口 -> A10 队列补齐 -> 教师零外采重抽 ---');
      precheckService.clearWindowPoolCache();
      teacherExternalCalls = 0;

      const coldOpts = await precheckService.getCreationOptions({
        startYear: 2011,
        now: new Date('2026-11-30T10:00:00+08:00'),
      });
      assert.strictEqual(teacherExternalCalls, 0, '冷库教师加载建场选项必须 0 次外采');

      const ourColdInds = indMeta.map((m) => coldOpts.industries.find((x) => x.industryNodeId === String(m.indNodeId)));
      assert.ok(ourColdInds.every(Boolean), '应识别全部 6 个测试一级行业');
      for (let i = 0; i < 4; i++) {
        // 原 8 只中 1 只 ST 已过滤，coarseCount 须为 7
        assert.strictEqual(ourColdInds[i].coarseCount, 7, 'ST 风险股必须从候选池过滤');
        assert.strictEqual(ourColdInds[i].status, 'pending_backfill', '冷库主档充足但缺数据的行业应标为 pending_backfill');
        assert.strictEqual(ourColdInds[i].enabled, false, '待补齐行业不得启用');
      }

      // 构造桩数据供 A10 补数（对废股返回空，对其余正常股返回完整 2010–2025 数据）
      const brokenCodes = new Set(indMeta.slice(0, 4).map((m) => m.stocks[0].code));
      const fullAnchorDates = [];
      for (let yr = 2011; yr <= 2025; yr++) {
        const yd = openByYear.get(yr);
        fullAnchorDates.push(yd[0], yd[yd.length - 1]);
      }
      let a10ExternalCalls = 0;
      const a10Deps = {
        marketDatasets: {
          readCnCompanyProfiles: async ({ codes }) => {
            a10ExternalCalls++;
            return codes.map((c) => ({ code: c, fsTableType: 'non_financial' }));
          },
          readStockDailySeries: async ({ tsCode }) => {
            a10ExternalCalls++;
            if (brokenCodes.has(tsCode)) return [];
            return fullAnchorDates.map((d, idx) => ({
              ts_code: tsCode,
              trade_date: d.replace(/-/g, ''),
              close: 10 + (idx % 5),
              source_code: 'lixinger_official',
            }));
          },
          readAdjustmentFactorSeries: async ({ tsCode }) => {
            a10ExternalCalls++;
            if (brokenCodes.has(tsCode)) return [];
            return fullAnchorDates.map((d) => ({
              ts_code: tsCode,
              trade_date: d.replace(/-/g, ''),
              adj_factor: 1.0,
              source_code: 'tushare',
            }));
          },
          readStockValuationHistory: async ({ tsCode }) => {
            a10ExternalCalls++;
            if (brokenCodes.has(tsCode)) return [];
            return fullAnchorDates.map((d) => ({
              ts_code: tsCode,
              trade_date: d.replace(/-/g, ''),
              pe_ttm: 14.5,
              pb: 1.8,
              total_mv: 5e6,
              circ_mv: 4.5e6,
              source_code: 'lixinger_official',
            }));
          },
        },
        referenceDatasets: {
          readTradingCalendar: async () => {
            a10ExternalCalls++;
            return [...year2009DecDates, ...year2010Dates].map((d) => ({
              cal_date: d.replace(/-/g, ''),
              is_open: '1',
            }));
          },
          readSuspensions: async () => {
            a10ExternalCalls++;
            return [];
          },
        },
        pbProjectionSync: { safeSyncValuations: async () => ({ ok: true }) },
      };

      // 先跑最小闭环：4 个行业各补齐 3 只（验证自动跳过废股并补齐前置 250 日历）
      const bfStage3 = await precheckService.runClassroomWindowBackfill({
        startYear: 2011,
        totalRounds: 15,
        perIndustryTarget: 3,
        targetIndustryCodes: indMeta.slice(0, 4).map((m) => m.indCode),
        deps: a10Deps,
      });
      assert.strictEqual(bfStage3.mode, 'prewarm');
      assert.ok(bfStage3.calendarBackfilledDays > 200, 'A10 补数应先补齐前置 250 交易日 SSE 日历');
      assert.ok(bfStage3.lookbackStartDate < '2010-12-01', `A10 回溯起点应与 250 交易日对齐，实际=${bfStage3.lookbackStartDate}`);
      assert.strictEqual(bfStage3.qualifiedCleanCodes.length, 12, '4 个行业应各凑齐 3 只干净股（共 12 只）');
      assert.strictEqual(bfStage3.rejectedCodes.length, 4, '每行业 1 只废股应自动跳过');

      // 运维补齐后首次读取（测量冷读/补齐首读耗时 + 外采 0 次）
      teacherExternalCalls = 0;
      const tAfterBfStart = Date.now();
      const postBfOpts = await precheckService.getCreationOptions({
        startYear: 2011,
        now: new Date('2026-11-30T10:00:00+08:00'),
      });
      const firstReadAfterBackfillMs = Date.now() - tAfterBfStart;
      assert.strictEqual(teacherExternalCalls, 0, 'A10 补齐后教师重读必须 0 外采');

      const readyMap = new Map(postBfOpts.industries.map((i) => [i.industryNodeId, i]));
      for (let i = 0; i < 4; i++) {
        const indRow = readyMap.get(String(indMeta[i].indNodeId));
        assert.strictEqual(indRow.status, 'ready');
        assert.strictEqual(indRow.enabled, true);
        assert.strictEqual(indRow.qualifiedCount, 3);
      }
      for (let i = 4; i < 6; i++) {
        const indRow = readyMap.get(String(indMeta[i].indNodeId));
        assert.strictEqual(indRow.status, 'pending_backfill');
        assert.strictEqual(indRow.enabled, false);
      }
      console.log(`  ✓ AC-01 通过（A10 补齐后首次读取耗时=${firstReadAfterBackfillMs}ms，教师外采=0）`);

      // =======================================================================
      // AC-02: 只从 ready 行业随机、恰好 3 只换一批提示、单组重抽保留其余 3 组、扩至每行业 6 只
      // =======================================================================
      console.log('--- AC-02: 仅 ready 行业抽样、恰好 3 只换一批提示、单组重抽与每行业 6 只预热 ---');
      const ourReadyIds = new Set(indMeta.slice(0, 4).map((m) => String(m.indNodeId)));
      const ourPendingIds = new Set(indMeta.slice(4, 6).map((m) => String(m.indNodeId)));

      // 纯函数直接校验 4 个恰好 3 只行业时的「换一批」保留提示与单组重抽保留其余 3 组
      const exactFourReady = indMeta.slice(0, 4).map((m) => readyMap.get(String(m.indNodeId)));
      const firstDraw = precheckService.buildRandomUniverseSelection({
        enabledIndustries: exactFourReady,
        seed: 'exact-3-seed',
      });
      const comboKey = firstDraw.groups
        .map((g) => `${g.industryNodeId}:${g.codes.slice().sort().join(',')}`)
        .sort()
        .join('|');
      const secondDraw = precheckService.buildRandomUniverseSelection({
        enabledIndustries: exactFourReady,
        excludeComboKey: comboKey,
        seed: 'exact-3-seed-2',
      });
      assert.ok(secondDraw.notes.some((n) => n.includes('仅存在唯一一组')), '4×3 唯一组合换一批必须返回明确提示');

      const singleResample = precheckService.buildRandomUniverseSelection({
        enabledIndustries: exactFourReady,
        lockedGroups: firstDraw.groups,
        targetGroupIndex: 1,
        seed: 'single-resample-3',
      });
      assert.deepStrictEqual(singleResample.groups[0].codes, firstDraw.groups[0].codes);
      assert.deepStrictEqual(singleResample.groups[2].codes, firstDraw.groups[2].codes);
      assert.deepStrictEqual(singleResample.groups[3].codes, firstDraw.groups[3].codes);
      assert.ok(singleResample.notes.some((n) => n.includes('仅有 3 只合格股')), '单组仅 3 只时应提示沿用');

      // 服务端抽样确认不抽中 pending_backfill 行业且外采为 0
      teacherExternalCalls = 0;
      const srvSample3 = await precheckService.sampleRealClassroomSelection({
        startYear: 2011,
        seed: 'srv-sample-3',
        now: new Date('2026-11-30T10:00:00+08:00'),
      });
      assert.strictEqual(teacherExternalCalls, 0);
      assert.strictEqual(srvSample3.groups.length, 4);
      for (const g of srvSample3.groups) {
        assert.ok(!ourPendingIds.has(String(g.industryNodeId)), '待补齐行业不得被随机抽中');
      }

      // 扩至每行业 6 只干净股
      const bfStage4 = await precheckService.runClassroomWindowBackfill({
        startYear: 2011,
        totalRounds: 15,
        perIndustryTarget: 6,
        targetIndustryCodes: indMeta.slice(0, 4).map((m) => m.indCode),
        deps: a10Deps,
      });
      assert.strictEqual(bfStage4.qualifiedCleanCodes.length, 12, '每行业应再补 3 只凑满 6 只（不重采已就绪的 12 只）');

      // 校验 A10 幂等重跑（AC-06 一部分）：全满 6 只后重跑新增尝试为 0
      a10ExternalCalls = 0;
      const bfIdempotent = await precheckService.runClassroomWindowBackfill({
        startYear: 2011,
        totalRounds: 15,
        perIndustryTarget: 6,
        targetIndustryCodes: indMeta.slice(0, 4).map((m) => m.indCode),
        deps: a10Deps,
      });
      assert.strictEqual(bfIdempotent.attemptedCodes.length, 0, '已达每行业 6 只后重跑 A10 不得再外采个股');
      assert.strictEqual(a10ExternalCalls, 0, '幂等重跑外部调用应为 0');

      // #173：沿现有 A10 仅使用入库事实发布池，清空进程缓存后教师仍能读取。
      const { applyContextPassthrough } = require('../domain/jobContextPassthrough');
      const requestedWindow = { startYear: 2011, totalRounds: 15, perIndustryTarget: 6, candidatePoolOnly: true };
      const { context, dropped } = applyContextPassthrough({ mode: 'core' }, {
        job_code: 'classroom_window_backfill', request_payload: requestedWindow,
      });
      assert.deepStrictEqual(dropped, []);
      assert.deepStrictEqual(context, { mode: 'core', ...requestedWindow });
      const published = await require('../services/jobRunners').runJobByCode(
        'classroom_window_backfill', 'manual', null, context,
      );
      assert.strictEqual(published.mode, 'candidate_pool_only');
      assert.strictEqual(published.candidatePool.published, true, JSON.stringify(published));
      assert.strictEqual(a10ExternalCalls, 0, '仅生成候选池不得外采');
      precheckService.clearWindowPoolCache();
      teacherExternalCalls = 0;
      const tColdStart = Date.now();
      const opts6 = await precheckService.readPublishedCreationOptions({
        startYear: 2011,
        now: new Date('2026-11-30T10:00:00+08:00'),
      });
      const coldRestartReadMs = Date.now() - tColdStart;
      assert.strictEqual(teacherExternalCalls, 0);

      const ready6Map = new Map(opts6.industries.map((i) => [i.industryNodeId, i]));
      const fourInds6 = indMeta.slice(0, 4).map((m) => ready6Map.get(String(m.indNodeId)));
      for (const ind of fourInds6) {
        assert.strictEqual(ind.qualifiedCount, 6, `行业 ${ind.industryName} 应已预热满 6 只`);
        assert.strictEqual(ind.cleanCount, 6);
      }

      // 连续 20 次热缓存抽样（含换一批与单组重抽）统计 P95 耗时
      const hotLatencies = [];
      await assert.rejects(
        precheckService.sampleRealClassroomSelection({ startYear: 1990, publishedOnly: true }),
        (error) => error.status === 409 && error.extra.code === 'CANDIDATE_POOL_NOT_READY',
      );
      const originalFetchCandidates = classroomRepo.fetchCnStockCandidatesForWindow;
      classroomRepo.fetchCnStockCandidatesForWindow = async () => assert.fail('教师读取已发布池不得扫描候选');
      let prevComboKey = null;
      let prevGroups = null;
      for (let i = 0; i < 20; i++) {
        const t0 = Date.now();
        const drawn = await precheckService.sampleRealClassroomSelection({
          startYear: 2011,
          excludeComboKey: prevComboKey,
          seed: `hot-run-${i}`,
          publishedOnly: true,
          now: new Date('2026-11-30T10:00:00+08:00'),
        });
        hotLatencies.push(Date.now() - t0);
        const curKey = drawn.groups.map((g) => `${g.industryNodeId}:${g.codes.slice().sort().join(',')}`).sort().join('|');
        if (prevComboKey) assert.notStrictEqual(curKey, prevComboKey, '每行业 6 只时换一批不应重复上一组合');
        prevComboKey = curKey;
        prevGroups = drawn.groups;
      }
      const hotP95Ms = p95(hotLatencies);
      assert.strictEqual(teacherExternalCalls, 0, '20 次热缓存抽样外采必须严格为 0');
      assert.ok(hotP95Ms < 300, `预热后热缓存 P95 应 < 300ms，实际=${hotP95Ms}ms`);

      // 单组重抽保留其余 3 组
      const single6 = await precheckService.sampleRealClassroomSelection({
        startYear: 2011,
        lockedGroups: prevGroups,
        targetGroupIndex: 2,
        seed: 'single-6-resample',
        expectedDataVersion: published.candidatePool.dataVersion,
        publishedOnly: true,
        now: new Date('2026-11-30T10:00:00+08:00'),
      });
      assert.deepStrictEqual(single6.groups[0].codes, prevGroups[0].codes);
      assert.deepStrictEqual(single6.groups[1].codes, prevGroups[1].codes);
      assert.deepStrictEqual(single6.groups[3].codes, prevGroups[3].codes);
      await assert.rejects(
        precheckService.sampleRealClassroomSelection({
          startYear: 2011, lockedGroups: prevGroups, targetGroupIndex: 2,
          publishedOnly: true, expectedDataVersion: 'previous-version',
        }),
        (error) => error.status === 409 && error.extra.code === 'CANDIDATE_POOL_CHANGED',
      );
      classroomRepo.fetchCnStockCandidatesForWindow = originalFetchCandidates;
      await pool.query('DELETE FROM public.classroom_candidate_pools WHERE start_year = 2011 AND total_rounds = 15');
      assert.strictEqual(teacherExternalCalls, 0);
      console.log(`  ✓ AC-02 通过（冷重启首读=${coldRestartReadMs}ms，热缓存 P95=${hotP95Ms}ms < 300ms，教师外采=0）`);

      // =======================================================================
      // AC-05: 防 NULL 确定性 SQL 择优 + 预览确认一致快照采用事实对比（含无关股允许确认与相关事实 409）
      // =======================================================================
      console.log('--- AC-05: NULL 市值排序反例 + 一致快照采用事实确认对比与耗时实测 ---');

      // 1) NULL 市值不得排在有效正市值前（lixinger_official 优先级更高但 total_market_cap = NULL，tushare 有正值 5e9）
      const nullTestInstId = indMeta[0].stocks[1].instId;
      const nullTestDate = '2025-12-30';
      await pool.query(
        `INSERT INTO market.daily_valuations (instrument_id, trade_date, source_id, total_market_cap, pe_ttm, pb)
         VALUES ($1, $2::date, $3, NULL, 99, 9.9), ($1, $2::date, $4, 5000000000, 12, 1.4)
         ON CONFLICT (instrument_id, trade_date, source_id)
         DO UPDATE SET total_market_cap = EXCLUDED.total_market_cap, pe_ttm = EXCLUDED.pe_ttm, pb = EXCLUDED.pb`,
        [nullTestInstId, nullTestDate, lixSourceId, tsSourceId]
      );
      const valRange = await classroomRepo.fetchDailyValuations([nullTestInstId], nullTestDate, nullTestDate);
      const valByDates = await classroomRepo.fetchDailyValuationsByDates([nullTestInstId], [nullTestDate]);
      assert.strictEqual(Number(valRange[0].total_market_cap), 5000000000, '区间查询中 NULL 市值绝不得排在有效正市值前');
      assert.strictEqual(Number(valByDates[0].total_market_cap), 5000000000, '边界日查询中 NULL 市值绝不得排在有效正市值前');
      await pool.query(
        `DELETE FROM market.daily_valuations WHERE instrument_id = $1 AND trade_date = $2::date`,
        [nullTestInstId, nullTestDate]
      );

      // 构造 4×3 选中组合（取每个行业前 3 只已就绪股，保留第 4 只作为“无关第 13 只股票”）
      const selectedGroups = indMeta.slice(0, 4).map((m) => ({
        industryNodeId: String(m.indNodeId),
        industryName: m.indName,
        codes: m.stocks.slice(1, 4).map((s) => s.code),
      }));
      const unrelatedInstId = indMeta[0].stocks[4].instId; // 第 13 只无关股

      // 2) 修改无关第 13 只股票行情/估值 -> 确认建场必须允许（201，不误报 409）
      const previewUnrelated = await classroomService.createCreationPreview({
        adminUser: teacherUser,
        title: `无关股测试_${tag}`,
        mode: 'real',
        blindMode: true,
        startYear: 2011,
        industries: selectedGroups,
      });
      assert.strictEqual(previewUnrelated.pass, true);
      createdPreviewIds.push(previewUnrelated.previewId);

      await pool.query(
        `UPDATE market.daily_bars SET close = close * 1.25 WHERE instrument_id = $1 AND trade_date = $2::date`,
        [unrelatedInstId, openByYear.get(2017)[0]]
      );
      const tConfirm0 = Date.now();
      const confirmedOk = await classroomService.confirmCreationPreview({
        adminUser: teacherUser,
        previewId: previewUnrelated.previewId,
        confirmRequestId: `cfm_unrelated_${tag}`,
      });
      const confirmLatencyMs = Date.now() - tConfirm0;
      assert.ok(confirmedOk && confirmedOk.classroom && confirmedOk.classroom.classroomId, '修改无关第 13 只股票时应允许确认建场');
      createdClassroomIds.push(confirmedOk.classroom.classroomId);

      // 3) 修改中间第 7 轮（2017 年）国债财富净值 -> 必须返回 409 PREVIEW_REFRESH_REQUIRED
      const previewBondMid = await classroomService.createCreationPreview({
        adminUser: teacherUser,
        title: `中轮国债修订_${tag}`,
        mode: 'real',
        blindMode: true,
        startYear: 2011,
        industries: selectedGroups,
      });
      assert.strictEqual(previewBondMid.pass, true);
      createdPreviewIds.push(previewBondMid.previewId);

      const mid2017End = openByYear.get(2017)[openByYear.get(2017).length - 1];
      await pool.query(
        `UPDATE market.index_valuation_history SET close = close * 1.08 WHERE index_code = 'CBA00601' AND trade_date = $1::date`,
        [mid2017End]
      );
      let midBondErr = null;
      try {
        await classroomService.confirmCreationPreview({
          adminUser: teacherUser,
          previewId: previewBondMid.previewId,
          confirmRequestId: `cfm_midbond_${tag}`,
        });
      } catch (e) {
        midBondErr = e;
      }
      assert.ok(midBondErr && midBondErr.status === 409 && midBondErr.extra.code === 'PREVIEW_REFRESH_REQUIRED', '中间轮次国债净值修订必须触发 409 刷新预览');
      if (midBondErr.extra && midBondErr.extra.newPreview && midBondErr.extra.newPreview.previewId) {
        createdPreviewIds.push(midBondErr.extra.newPreview.previewId);
      }

      // 4) 转债校准样本原地 UPDATE（行数与最大日期不变，仅改中位数）-> 必须返回 409 PREVIEW_REFRESH_REQUIRED
      const previewCb = await classroomService.createCreationPreview({
        adminUser: teacherUser,
        title: `转债原地更新_${tag}`,
        mode: 'real',
        blindMode: true,
        startYear: 2011,
        industries: selectedGroups,
      });
      assert.strictEqual(previewCb.pass, true);
      createdPreviewIds.push(previewCb.previewId);

      await pool.query(
        `UPDATE market.convertible_bond_daily_metrics
         SET conversion_premium_pct = conversion_premium_pct + 25
         WHERE instrument_id = $1`,
        [createdCbInstIds[0]]
      );
      let cbUpdateErr = null;
      try {
        await classroomService.confirmCreationPreview({
          adminUser: teacherUser,
          previewId: previewCb.previewId,
          confirmRequestId: `cfm_cb_${tag}`,
        });
      } catch (e) {
        cbUpdateErr = e;
      }
      assert.ok(cbUpdateErr && cbUpdateErr.status === 409 && cbUpdateErr.extra.code === 'PREVIEW_REFRESH_REQUIRED', '转债校准输入原地更新必须触发 409 刷新预览');
      if (cbUpdateErr.extra && cbUpdateErr.extra.newPreview && cbUpdateErr.extra.newPreview.previewId) {
        createdPreviewIds.push(cbUpdateErr.extra.newPreview.previewId);
      }

      // 5) 修改预览内第 1 只股票的历史复权因子 -> 必须返回 409 PREVIEW_REFRESH_REQUIRED
      const previewAdj = await classroomService.createCreationPreview({
        adminUser: teacherUser,
        title: `选中股复权修订_${tag}`,
        mode: 'real',
        blindMode: true,
        startYear: 2011,
        industries: selectedGroups,
      });
      assert.strictEqual(previewAdj.pass, true);
      createdPreviewIds.push(previewAdj.previewId);

      await pool.query(
        `UPDATE market.adjustment_factors SET adj_factor = adj_factor * 1.5 WHERE instrument_id = $1 AND trade_date = $2::date`,
        [indMeta[0].stocks[1].instId, openByYear.get(2015)[openByYear.get(2015).length - 1]]
      );
      let adjErr = null;
      try {
        await classroomService.confirmCreationPreview({
          adminUser: teacherUser,
          previewId: previewAdj.previewId,
          confirmRequestId: `cfm_adj_${tag}`,
        });
      } catch (e) {
        adjErr = e;
      }
      assert.ok(adjErr && adjErr.status === 409 && adjErr.extra.code === 'PREVIEW_REFRESH_REQUIRED', '选中股复权因子修订必须触发 409 刷新预览');
      if (adjErr.extra && adjErr.extra.newPreview && adjErr.extra.newPreview.previewId) {
        createdPreviewIds.push(adjErr.extra.newPreview.previewId);
      }

      // 6) 调整 SW2021 行业树归属 -> 必须返回 409 PREVIEW_REFRESH_REQUIRED
      const previewTree = await classroomService.createCreationPreview({
        adminUser: teacherUser,
        title: `行业树调整_${tag}`,
        mode: 'real',
        blindMode: true,
        startYear: 2011,
        industries: selectedGroups,
      });
      assert.strictEqual(previewTree.pass, true);
      createdPreviewIds.push(previewTree.previewId);

      await pool.query(
        `UPDATE core.industry_nodes SET parent_id = $1, level = 2 WHERE industry_node_id = $2`,
        [indMeta[0].indNodeId, indMeta[1].indNodeId]
      );
      let treeErr = null;
      try {
        await classroomService.confirmCreationPreview({
          adminUser: teacherUser,
          previewId: previewTree.previewId,
          confirmRequestId: `cfm_tree_${tag}`,
        });
      } catch (e) {
        treeErr = e;
      } finally {
        await pool.query(
          `UPDATE core.industry_nodes SET parent_id = NULL, level = 1 WHERE industry_node_id = $1`,
          [indMeta[1].indNodeId]
        );
      }
      assert.ok(treeErr && treeErr.status === 409 && treeErr.extra.code === 'PREVIEW_REFRESH_REQUIRED', '行业树调整必须触发 409 刷新预览');
      assert.strictEqual(teacherExternalCalls, 0, '预览与确认全链路外采必须为 0');
      console.log(`  ✓ AC-05 通过（一致快照确认复算耗时=${confirmLatencyMs}ms，教师外采=0）`);

      // =======================================================================
      // AC-06: 只读预演 CLI 护栏（禁 --apply 写库旁路，只读预演 0 写库 0 外采）
      // =======================================================================
      console.log('--- AC-06: 只读预演 CLI 护栏与 0 写库 0 外采 ---');
      const parsedForbidden = prewarmCli.parseArgs(['--apply', '--start-year=2011']);
      assert.strictEqual(parsedForbidden.forbiddenWriteFlag, '--apply', 'CLI 必须拒绝 --apply 写库旁路');

      teacherExternalCalls = 0;
      const dryPlan = await precheckService.planClassroomPrewarm({
        startYear: 2011,
        totalRounds: 15,
        perIndustryTarget: 6,
        targetIndustryCodes: indMeta.map((m) => m.indCode),
        now: new Date('2026-11-30T10:00:00+08:00'),
      });
      assert.strictEqual(teacherExternalCalls, 0, '只读预演不得产生任何外部请求');
      assert.strictEqual(dryPlan.readyIndustriesCount, 4);
      assert.strictEqual(dryPlan.pendingBackfillIndustriesCount, 2);
      assert.strictEqual(dryPlan.totalPlannedCodes, 8, '2 个待补齐行业各 4 只候选，共 8 只拟补');

      // AC-06b: 预演上限必须计入备选股与资料查询批次；设置 limitCodes 时同步约束预演上限与前置 readCnCompanyProfiles 范围
      const pendingCodes = indMeta.slice(4, 6).map((m) => m.indCode);
      const capPlan = await precheckService.planClassroomPrewarm({
        startYear: 2011,
        totalRounds: 15,
        perIndustryTarget: 3,
        targetIndustryCodes: pendingCodes,
        now: new Date('2026-11-30T10:00:00+08:00'),
      });
      assert.strictEqual(capPlan.totalPlannedCodes, 6, '2 行业各目标 3 只，首选应为 6');
      assert.strictEqual(capPlan.totalBackupCodes, 2, '2 行业各剩余 1 只备选，共 2 只备选');
      assert.strictEqual(capPlan.maxAttemptableCodes, 8, '无 limitCodes 时最坏尝试上限必须包含备选股（6+2=8）');
      assert.strictEqual(capPlan.profilePrefetchCodes, 8, '无 limitCodes 时前置资料查询应覆盖全部 8 只');
      assert.strictEqual(capPlan.estimatedLixingerCalls, 8 * 6 + 1, '理杏仁调用上限必须按最坏 8 只 + 1 批资料查询计算');
      assert.strictEqual(capPlan.estimatedTushareCalls, 8 * 7 + (capPlan.hasFullLookbackCalendar ? 0 : 1), 'Tushare 调用上限必须按最坏 8 只计算');

      const limitedPlan = await precheckService.planClassroomPrewarm({
        startYear: 2011,
        totalRounds: 15,
        perIndustryTarget: 3,
        targetIndustryCodes: pendingCodes,
        limitCodes: 4,
        now: new Date('2026-11-30T10:00:00+08:00'),
      });
      assert.strictEqual(limitedPlan.maxAttemptableCodes, 4, 'limitCodes=4 时最坏尝试上限不得超过 4');
      assert.strictEqual(limitedPlan.profilePrefetchCodes, 4, 'limitCodes=4 时前置资料查询范围不得超过 4');
      assert.strictEqual(limitedPlan.estimatedLixingerCalls, 4 * 6 + 1, 'limitCodes=4 时理杏仁上限按 4 只 + 1 批资料计算');

      let prefetchedProfileCodes = [];
      const spyDs = {
        ...marketDatasets,
        readCnCompanyProfiles: async ({ codes }) => {
          prefetchedProfileCodes = prefetchedProfileCodes.concat(codes || []);
          return (codes || []).map((code) => ({ code, fsTableType: 'non_financial' }));
        },
        readStockDailySeries: async () => ({ rows: [] }),
        readAdjustmentFactorSeries: async () => ({ rows: [] }),
        readStockValuationHistory: async () => ({ rows: [] }),
      };
      const limitedRun = await precheckService.runClassroomWindowBackfill({
        startYear: 2011,
        totalRounds: 15,
        perIndustryTarget: 3,
        targetIndustryCodes: pendingCodes,
        limitCodes: 4,
        deps: { marketDatasets: spyDs },
      });
      assert.ok(prefetchedProfileCodes.length <= 4, `limitCodes=4 时前置资料查询不得超过 4 只，实际=${prefetchedProfileCodes.length}`);
      assert.ok(limitedRun.attemptedCodes.length <= 4, `limitCodes=4 时实际尝试数不得超过 4 只，实际=${limitedRun.attemptedCodes.length}`);
      // limitedRun 属于后台 A10 任务执行路径，不计入教师只读外采统计
      teacherExternalCalls = 0;
      console.log('  ✓ AC-06 通过（CLI 禁写库、预演含备选上限、limitCodes 同步约束资料查询范围与实际尝试数）');

      console.log('\n=== 性能与外采实测汇总 ===');
      console.log(`- 预热后热缓存 P95（20次抽样）：${hotP95Ms} ms（目标 < 300ms）`);
      console.log(`- 进程重启冷缓存首读：${coldRestartReadMs} ms`);
      console.log(`- A10 补齐后首次读取：${firstReadAfterBackfillMs} ms`);
      console.log(`- 预览确认一致快照复算：${confirmLatencyMs} ms`);
      console.log(`- 教师全路径外采次数：${teacherExternalCalls} 次（恒为 0）`);
      console.log('\nstock-classroom-selection-prewarm.test.js: ALL PASSED');
    } finally {
      marketDatasets.readStockDailySeries = origDs.readStockDailySeries;
      marketDatasets.readAdjustmentFactorSeries = origDs.readAdjustmentFactorSeries;
      marketDatasets.readStockValuationHistory = origDs.readStockValuationHistory;
      marketDatasets.readCnCompanyProfiles = origDs.readCnCompanyProfiles;
      referenceDatasets.readSuspensions = origDs.readSuspensions;
      referenceDatasets.readTradingCalendar = origDs.readTradingCalendar;
    }
  } finally {
    if (pool) {
      await pool.end().catch(() => {});
    }
    try {
      await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]);
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`);
    } catch (_) { /* ignore */ }
    await admin.end().catch(() => {});
  }
}

run().catch((err) => {
  console.error('stock-classroom-selection-prewarm.test.js FAILED:', err && err.stack ? err.stack : err);
  process.exit(1);
});

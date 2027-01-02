// 双市场（A 股 + 港股）实时选股多阶段精确漏斗 + 按需水合 + 格雷厄姆 TOAST 收窄零差异回归。
// 覆盖：
//   1. CN / HK × V1 / V2：漏斗模式（SCREEN_FUNNEL_ENABLED=1）与全市场模式（SCREEN_FUNNEL_ENABLED=0）
//      逐字段零差异（quality 全部字段、industryIdentityCounts、30 席 portfolio、PASS/FAIL/RISK/PENDING/
//      NOT_APPLICABLE 分页候选、以及每一只股票的单股详情 detail）。
//   2. 5 类核心边界：0 年报新股、港股非 12-31 财年与多币种汇率、跨财年重复分红、ST/停牌与 R05=FAIL
//      优先级（FAIL 支配 RISK）、V2 PB×PE=22.5 临界与未知 TTM 留待 Stage 4。
//   3. SQL 收窄探针：验证 Stage 1/2/3 淘汰标的绝不进入下游重查询，loadAnnualDividends 仅查 PASS 池，
//      Graham loadEquityFacts 仅查 PB 缺失标的，且 Tushare raw_payload 回退不退化。
// 运行：npm.cmd run test:file -- server/test/stock-selection-funnel-equivalence.test.js
'use strict';

const assert = require('assert');
const path = require('path');
const { Client } = require('pg');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });
const { testDatabaseConfig } = require('./lib/testDatabase');
const repo = require('../repositories/stockSelectionRepository');
const pbProjectionRepository = require('../repositories/pbProjectionRepository');
const service = require('../services/stockSelectionService');
// 反馈 F-01：本文件验证漏斗/全市场零差异与边界合同，不构造全市场覆盖数据；数据完整性门控在此替身为就绪，
// 门控本身由专门的覆盖回归用例验证（feedback-342-f01-f02-integrity）。
require('../services/stockSelectionReadiness').assessPeriodReadiness = async () => ({
  ready: true, readinessStatus: 'ready', waitReason: null,
  missingDatasets: [], missingDomains: [], evidence: {},
});

let checks = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); checks += 1; };
const eq = (actual, expected, msg) => { assert.strictEqual(actual, expected, msg); checks += 1; };
const deepEq = (actual, expected, msg) => { assert.deepStrictEqual(actual, expected, msg); checks += 1; };

const AS_OF = '2026-11-18';
const PREFIX = 'FN_EQ_TEST_';
const CN_IND_CODE = 'FN_SW_IND';
const HK_IND_CODE = 'FN_HS_IND';

const CN_SPECS = [
  { key: 'pass_pb', code: '698201.SH', name: `${PREFIX}PASS_PB`, pb: '0.90', pe: '8.0', cap: '45000000000', price: 10, equity: 5e10, div: 0.5, histPb: 1.4, years: 11 },
  { key: 'pass_prod', code: '698202.SH', name: `${PREFIX}PASS_PROD`, pb: '1.80', pe: '10.0', cap: '54000000000', price: 18, equity: 3e10, div: 0.4, histPb: 3.2, minHistPb: 0.9, years: 11 },
  { key: 'pass_edge_pb', code: '698203.SH', name: `${PREFIX}PASS_EDGE`, pb: '1.50', pe: '20.0', cap: '45000000000', price: 15, equity: 3e10, div: 0.3, histPb: 2.0, years: 11 },
  { key: 'fail_s1_prod', code: '698204.SH', name: `${PREFIX}FAIL_S1_PROD`, pb: '2.50', pe: '20.0', cap: '125000000000', price: 25, equity: 5e10, div: 0.5, histPb: 3.5, years: 11 },
  { key: 'fail_s1_edge', code: '698205.SH', name: `${PREFIX}FAIL_S1_EDGE`, pb: '1.5001', pe: '15.0', cap: '45000000000', price: 15, equity: 3e10, div: 0.5, histPb: 2.1, years: 11 },
  { key: 'fail_s2_eq', code: '698206.SH', name: `${PREFIX}FAIL_S2_EQ`, pb: '0.80', pe: '9.0', cap: '1600000000', price: 8, equity: 2e9, div: 0.2, histPb: 1.5, years: 11 },
  { key: 'fail_s3_div', code: '698207.SH', name: `${PREFIX}FAIL_S3_DIV`, pb: '0.85', pe: '9.0', cap: '25500000000', price: 9, equity: 3e10, div: 0, oldDivYear: 2020, histPb: 1.6, years: 11 },
  { key: 'risk_fail_eq', code: '698208.SH', name: `*ST${PREFIX}RISK_FAIL`, pb: '0.80', pe: '8.0', cap: '1600000000', price: 8, equity: 2e9, div: 0.2, histPb: 1.5, years: 11 },
  { key: 'risk_only', code: '698209.SH', name: `${PREFIX}RISK_SUSP`, pb: '0.85', pe: '9.0', cap: '25500000000', price: 9, equity: 3e10, div: 0.4, histPb: 1.7, years: 11, suspended: true },
  { key: 'na_ipo', code: '698210.SH', name: `${PREFIX}NA_IPO`, pb: null, pe: null, cap: '15000000000', price: 15, equity: null, div: null, histPb: null, years: 0, listDate: '2026-10-10' },
  { key: 'pend_ttm', code: '698211.SH', name: `${PREFIX}PEND_TTM`, pb: '2.00', pe: '-10.0', cap: '60000000000', price: 20, equity: 3e10, div: 0.4, histPb: 2.5, years: 11, skipIncomeProfit: true },
  { key: 'fail_s4_pb', code: '698212.SH', name: `${PREFIX}FAIL_S4_PB`, pb: '0.80', pe: '8.0', cap: '24000000000', price: 8, equity: 3e10, div: 0.4, histPb: 0.8, minHistPb: 0.8, years: 11, fullPbCover: true },
  { key: 'pass_anom', code: '698213.SH', name: `${PREFIX}PASS_ANOM`, pb: '0.75', pe: '6.0', cap: '22500000000', price: 7.5, equity: 3e10, div: 0.5, histPb: 1.8, years: 11, anomalyLatestProfit: 5e10 },
];

const HK_SPECS = [
  { key: 'hk_pass_mar', code: '09821.HK', name: `${PREFIX}HK_PASS_MAR`, pb: '0.70', pe: '7.5', cap: '14000000000', price: 7, equity: 2e10, eqCcy: 'HKD', div: 0.35, histPb: 1.5, years: 11, fyEnd: '03-31', dupDiv: true },
  { key: 'hk_fail_s1', code: '09822.HK', name: `${PREFIX}HK_FAIL_S1`, pb: '3.00', pe: '15.0', cap: '60000000000', price: 30, equity: 2e10, eqCcy: 'HKD', div: 0.5, histPb: 3.5, years: 11, fyEnd: '12-31' },
  { key: 'hk_fail_s2', code: '09823.HK', name: `${PREFIX}HK_FAIL_S2`, pb: '0.70', pe: '8.0', cap: '3500000000', price: 3.5, equity: 5e9, eqCcy: 'HKD', div: 0.2, histPb: 1.4, years: 11, fyEnd: '12-31' },
  { key: 'hk_fail_s3', code: '09824.HK', name: `${PREFIX}HK_FAIL_S3`, pb: '0.75', pe: '8.0', cap: '18750000000', price: 8, equity: 2.5e10, eqCcy: 'HKD', div: 0, oldDivYear: 2021, histPb: 1.5, years: 11, fyEnd: '12-31' },
  { key: 'hk_na_fx', code: '09825.HK', name: `${PREFIX}HK_NA_FX`, pb: '0.80', pe: '8.0', cap: '16000000000', price: 8, equity: 2e10, eqCcy: 'USD', div: 0.3, histPb: 1.5, years: 11, fyEnd: '12-31' },
  { key: 'hk_graham_nullpb', code: '09826.HK', name: `${PREFIX}HK_GR_NULLPB`, pb: null, pe: '9.0', cap: '1000000000', price: 5, equity: 2e9, eqCcy: 'HKD', div: 0.2, histPb: 1.3, years: 11, fyEnd: '12-31', ca: 3e9, cl: 5e8, tl: 5e8 },
];

const ALL_CODES = [...CN_SPECS.map(s => s.code), ...HK_SPECS.map(s => s.code)];

function stripCacheMeta(payload) {
  const clone = JSON.parse(JSON.stringify(payload));
  delete clone.cache;
  delete clone.computedAt;
  if (clone.coverage) {
    delete clone.coverage.funnel;
    // withEquity / withAnnualHistory / pbWindow.marketDays 在漏斗模式下仅统计实际加载子集，
    // 业务核心不变量为 candidates / portfolio / quality / industryIdentityCounts。
    delete clone.coverage.withEquity;
    delete clone.coverage.withAnnualHistory;
    if (clone.coverage.pbWindow) delete clone.coverage.pbWindow.marketDays;
  }
  return clone;
}

function stripDetailMarketDays(candidate) {
  const clone = JSON.parse(JSON.stringify(candidate));
  if (clone && clone.detail && clone.detail.pbWindow && Object.prototype.hasOwnProperty.call(clone.detail.pbWindow, 'marketDays')) {
    delete clone.detail.pbWindow.marketDays;
  }
  return clone;
}

async function seedCalendar(client, exchange, fromDate, toDate) {
  await client.query(`
    INSERT INTO market.trade_calendar (exchange, trade_date, is_open, source_code)
    SELECT $1, d::date, EXTRACT(ISODOW FROM d) < 6, 'fn_eq_test'
      FROM generate_series($2::date, $3::date, interval '1 day') d
    ON CONFLICT (exchange, trade_date) DO NOTHING`, [exchange, fromDate, toDate]);
}

async function cleanup(client) {
  const { rows } = await client.query(`SELECT instrument_id FROM core.instruments WHERE canonical_code = ANY($1::text[])`, [ALL_CODES]);
  const iids = rows.map(r => Number(r.instrument_id));
  const cRes = await client.query(`SELECT company_id FROM core.companies WHERE legal_name LIKE $1`, [`${PREFIX}%`]);
  const cids = cRes.rows.map(r => Number(r.company_id));
  if (iids.length) {
    await client.query(`DELETE FROM analytics.stock_daily_pb_picked WHERE instrument_id = ANY($1::bigint[])`, [iids]);
    await client.query(`DELETE FROM analytics.instrument_pb_monthly_summary WHERE instrument_id = ANY($1::bigint[])`, [iids]);
    await client.query(`DELETE FROM market.stock_suspend_calendar WHERE instrument_id = ANY($1::bigint[])`, [iids]);
    await client.query(`DELETE FROM market.daily_valuations WHERE instrument_id = ANY($1::bigint[])`, [iids]);
    await client.query(`DELETE FROM market.daily_bars WHERE instrument_id = ANY($1::bigint[])`, [iids]);
    await client.query(`DELETE FROM fundamental.corporate_actions WHERE instrument_id = ANY($1::bigint[])`, [iids]);
    await client.query(`DELETE FROM core.company_instruments WHERE instrument_id = ANY($1::bigint[])`, [iids]);
    await client.query(`DELETE FROM core.instruments WHERE instrument_id = ANY($1::bigint[])`, [iids]);
  }
  if (cids.length) {
    await client.query(`DELETE FROM fundamental.statement_balance_cas WHERE report_id IN (SELECT report_id FROM fundamental.financial_reports WHERE company_id = ANY($1::bigint[]))`, [cids]);
    await client.query(`DELETE FROM fundamental.statement_balance_hkfrs WHERE report_id IN (SELECT report_id FROM fundamental.financial_reports WHERE company_id = ANY($1::bigint[]))`, [cids]);
    await client.query(`DELETE FROM fundamental.financial_facts WHERE report_id IN (SELECT report_id FROM fundamental.financial_reports WHERE company_id = ANY($1::bigint[]))`, [cids]);
    await client.query(`DELETE FROM fundamental.financial_reports WHERE company_id = ANY($1::bigint[])`, [cids]);
    await client.query(`DELETE FROM core.company_industry_memberships WHERE company_id = ANY($1::bigint[])`, [cids]);
    await client.query(`DELETE FROM core.companies WHERE company_id = ANY($1::bigint[])`, [cids]);
  }
  await client.query(`DELETE FROM core.industry_nodes WHERE industry_code = ANY($1::text[])`, [[CN_IND_CODE, HK_IND_CODE]]);
  await client.query(`DELETE FROM analytics.stock_selection_universe_artifacts WHERE target_date = $1::date`, [AS_OF]);
  await client.query(`DELETE FROM market.trade_calendar WHERE source_code = 'fn_eq_test'`);
  await client.query(`DELETE FROM market.fx_rates WHERE base_currency = 'HKD' AND quote_currency = 'CNY' AND rate_date = DATE '2026-03-31'`);
}

async function seedMarketFixture(client, market, specs, sourceId, tushareSourceId) {
  const isHk = market === 'HK';
  const exchange = isHk ? 'HKEX' : 'SSE';
  const currency = isHk ? 'HKD' : 'CNY';
  const taxCode = isHk ? 'HSICS' : 'SW2021';
  const indCode = isHk ? HK_IND_CODE : CN_IND_CODE;

  await seedCalendar(client, exchange, '2016-11-18', AS_OF);
  if (isHk) {
    await client.query(`
      INSERT INTO market.fx_rates (base_currency, quote_currency, rate_date, rate, source_id)
      VALUES ('HKD', 'CNY', DATE '2025-12-31', 0.92, $2),
             ('HKD', 'CNY', DATE '2026-03-31', 0.92, $2),
             ('HKD', 'CNY', $1::date, 0.92, $2)
      ON CONFLICT DO NOTHING`, [AS_OF, sourceId]);
  }
  await client.query(`
    INSERT INTO market.index_valuation_history(index_code, valuation_method, trade_date, close, pe_ttm, pb, source_code)
    VALUES($1, 'market_cap_weighted', $2::date, 5000, 12, 1.4, 'lixinger_official')
    ON CONFLICT DO NOTHING`, [isHk ? 'HSI' : '000985', AS_OF]);

  let taxRow = (await client.query(`SELECT taxonomy_id FROM core.industry_taxonomies WHERE taxonomy_code = $1 LIMIT 1`, [taxCode])).rows[0];
  if (!taxRow) {
    taxRow = (await client.query(`SELECT taxonomy_id FROM core.industry_taxonomies WHERE taxonomy_code = 'SW2021' LIMIT 1`)).rows[0];
  }
  const nodeId = (await client.query(`
    INSERT INTO core.industry_nodes(taxonomy_id, industry_code, industry_name, level)
    VALUES($1, $2, $3, 1) RETURNING industry_node_id`, [taxRow.taxonomy_id, indCode, `${market}漏斗测试行业`])).rows[0].industry_node_id;

  const mapByKey = {};
  const instrumentIds = [];

  for (const spec of specs) {
    const companyId = Number((await client.query(`
      INSERT INTO core.companies(legal_name, short_name, country_code, company_type)
      VALUES($1, $2, $3, 'listed') RETURNING company_id`,
    [`${PREFIX}${spec.code}`, spec.code, isHk ? 'HK' : 'CN'])).rows[0].company_id);
    const listDate = spec.listDate || '2010-01-01';
    const instrumentId = Number((await client.query(`
      INSERT INTO core.instruments(canonical_code, name, asset_class, market, exchange_code, currency_code, list_date, status)
      VALUES($1, $2, 'stock', $3, $4, $5, $6::date, 'listed') RETURNING instrument_id`,
    [spec.code, spec.name, market, exchange, currency, listDate])).rows[0].instrument_id);
    await client.query(`
      INSERT INTO core.company_instruments(company_id, instrument_id, relation_type, valid_from)
      VALUES($1, $2, 'issued_by', $3::date)`, [companyId, instrumentId, listDate]);
    await client.query(`
      INSERT INTO core.company_industry_memberships(company_id, industry_node_id, source_id, valid_from, is_current)
      VALUES($1, $2, $3, $4::date, true)`, [companyId, nodeId, sourceId, listDate]);
    await client.query(`
      INSERT INTO market.daily_bars(instrument_id, trade_date, source_id, open, high, low, close, volume, amount, bar_status, price_adjust, quality_status)
      VALUES($1, $2::date, $3, $4, $4, $4, $4, 10000, 100000, 'terminal', 'none', 'passed')`,
    [instrumentId, AS_OF, sourceId, spec.price]);
    if (spec.suspended) {
      await client.query(`
        INSERT INTO market.stock_suspend_calendar(instrument_id, trade_date, suspend_type, source_id)
        VALUES($1, $2::date, 'S', $3) ON CONFLICT DO NOTHING`, [instrumentId, AS_OF, tushareSourceId]);
    }
    await client.query(`
      INSERT INTO market.daily_valuations(instrument_id, trade_date, source_id, pb, pe_ttm, total_market_cap, currency_code)
      VALUES($1, $2::date, $3, $4, $5, $6, $7)`,
    [instrumentId, AS_OF, sourceId, spec.pb, spec.pe, spec.cap, currency]);

    if (spec.fullPbCover) {
      // 完整覆盖 10 年交易日、且每天 PB 均为 0.8（不大于 1 且极值比=1 < 3），确保 R02 明确判 FAIL。
      await client.query(`
        INSERT INTO market.daily_valuations(instrument_id, trade_date, source_id, pb, pe_ttm, total_market_cap, currency_code)
        SELECT $1, c.trade_date, $2, $3, $4, $5, $6
          FROM market.trade_calendar c
         WHERE c.exchange = $7 AND c.is_open = true
           AND c.trade_date > DATE '2016-11-18' AND c.trade_date < $8::date
        ON CONFLICT DO NOTHING`,
      [instrumentId, sourceId, spec.histPb, spec.pe, spec.cap, currency, exchange, AS_OF]);
    } else if (spec.histPb !== null && spec.histPb !== undefined) {
      await client.query(`
        INSERT INTO market.daily_valuations(instrument_id, trade_date, source_id, pb, pe_ttm, total_market_cap, currency_code)
        VALUES($1, DATE '2024-06-14', $2, $3, $4, $5, $6)
        ON CONFLICT DO NOTHING`, [instrumentId, sourceId, spec.histPb, spec.pe, spec.cap, currency]);
      if (spec.minHistPb) {
        await client.query(`
          INSERT INTO market.daily_valuations(instrument_id, trade_date, source_id, pb, pe_ttm, total_market_cap, currency_code)
          VALUES($1, DATE '2023-06-14', $2, $3, $4, $5, $6)
          ON CONFLICT DO NOTHING`, [instrumentId, sourceId, spec.minHistPb, spec.pe, spec.cap, currency]);
      }
    }

    const eqCcy = spec.eqCcy || currency;
    const fyEnd = spec.fyEnd || '12-31';
    const reportEndYear = fyEnd === '03-31' ? 2026 : 2025;
    const reportStartYear = reportEndYear - (spec.years || 0) + 1;

    for (let y = reportStartYear; y <= reportEndYear && spec.years > 0; y += 1) {
      const periodEnd = `${y}-${fyEnd}`;
      const annDate = fyEnd === '03-31' ? `${y}-06-30` : `${y + 1}-03-31`;
      const rawMeta = { ts_code: spec.code, currency: eqCcy, __statement_coverage: { market, value_basis: 'source_original_t_o' } };
      if (!spec.skipIncomeProfit) {
        const incId = (await client.query(`
          INSERT INTO fundamental.financial_reports
            (company_id, report_kind, period_end, period_type, statement_scope, announced_at, source_id, raw_payload,
             payload_meta_synced, payload_ts_code, payload_market, payload_currency, payload_value_basis,
             source_version, update_flag, is_current_version, report_type)
          VALUES($1, 'income', $2::date, 'annual', 'consolidated', $3::date, $4, $5::jsonb,
                 true, $6, $7, $8, 'source_original_t_o', 'v1', '', true, '1') RETURNING report_id`,
        [companyId, periodEnd, annDate, sourceId, JSON.stringify(rawMeta), spec.code, market, eqCcy])).rows[0].report_id;
        const profitVal = (y === reportEndYear && spec.anomalyLatestProfit) ? spec.anomalyLatestProfit : 1e9;
        await client.query(`
          INSERT INTO fundamental.financial_facts(report_id, statement_type, metric_code, numeric_value, unit_code, currency_code, source_field, is_calculated)
          VALUES($1, 'income', 'net_profit_parent', $2, $3::text, $3::text, 'np', false)`, [incId, profitVal, eqCcy]);
      }
      if (spec.equity !== null && spec.equity !== undefined) {
        // 用其中 1 只 CN 股票验证 Tushare raw_payload->>'total_cur_assets' 回退（宽表与 facts 均不写）。
        const useTushareFallback = !isHk && spec.key === 'pass_edge_pb' && y === reportEndYear;
        const balPayload = useTushareFallback
          ? Object.assign({}, rawMeta, { total_cur_assets: '90000000000', total_cur_liab: '10000000000', total_liab: '10000000000' })
          : rawMeta;
        const balId = (await client.query(`
          INSERT INTO fundamental.financial_reports
            (company_id, report_kind, period_end, period_type, statement_scope, announced_at, source_id, raw_payload,
             payload_meta_synced, payload_ts_code, payload_market, payload_currency, payload_value_basis,
             source_version, update_flag, is_current_version, report_type)
          VALUES($1, 'balance', $2::date, 'annual', 'consolidated', $3::date, $4, $5::jsonb,
                 true, $6, $7, $8, 'source_original_t_o', 'v1', '', true, '1') RETURNING report_id`,
        [companyId, periodEnd, annDate, useTushareFallback ? tushareSourceId : sourceId, JSON.stringify(balPayload), spec.code, market, eqCcy])).rows[0].report_id;
        await client.query(`
          INSERT INTO fundamental.financial_facts(report_id, statement_type, metric_code, numeric_value, unit_code, currency_code, source_field, is_calculated)
          VALUES($1, 'balance', 'equity_parent', $2, $3::text, $3::text, 'eq', false),
                ($1, 'balance', 'total_assets', $4, $3::text, $3::text, 'ta', false),
                ($1, 'balance', 'total_liabilities', $5, $3::text, $3::text, 'tl', false)`,
        [balId, spec.equity, eqCcy, spec.equity * 2, spec.tl !== undefined ? spec.tl : spec.equity]);
        if (!useTushareFallback) {
          const ca = spec.ca !== undefined ? spec.ca : (spec.key === 'pass_pb' ? 8e10 : 1e10);
          const cl = spec.cl !== undefined ? spec.cl : 5e9;
          await client.query(`
            INSERT INTO fundamental.financial_facts(report_id, statement_type, metric_code, numeric_value, unit_code, currency_code, source_field, is_calculated)
            VALUES($1, 'balance', 'total_current_assets', $2, $3::text, $3::text, 'ca', false),
                  ($1, 'balance', 'total_current_liabilities', $4, $3::text, $3::text, 'cl', false)`,
          [balId, ca, eqCcy, cl]);
        }
      }
      if (spec.div && spec.div > 0) {
        const exDate = fyEnd === '03-31' ? `${y}-07-15` : `${y + 1}-06-15`;
        const divAnn = fyEnd === '03-31' ? `${y}-06-20` : `${y + 1}-05-01`;
        await client.query(`
          INSERT INTO fundamental.corporate_actions
            (instrument_id, action_type, fiscal_period_end, announced_at, ex_date, status, cash_per_share_pre_tax,
             stock_dividend_ratio, capitalization_ratio, total_cash_amount, currency_code, source_id, source_key)
          VALUES($1, 'dividend', $2::date, $3::date, $4::date, '实施', $5, 0, 0, $6, $7, $8, $9)`,
        [instrumentId, periodEnd, divAnn, exDate, spec.div, spec.div * 1e8, currency, sourceId, `FN-${instrumentId}-${y}`]);
        if (spec.dupDiv && y === reportEndYear) {
          // 跨财年同除息日同金额重复分红边界。
          await client.query(`
            INSERT INTO fundamental.corporate_actions
              (instrument_id, action_type, fiscal_period_end, announced_at, ex_date, status, cash_per_share_pre_tax,
               stock_dividend_ratio, capitalization_ratio, total_cash_amount, currency_code, source_id, source_key)
            VALUES($1, 'dividend', $2::date, $3::date, $4::date, '实施', $5, 0, 0, $6, $7, $8, $9)`,
          [instrumentId, `${y - 1}-${fyEnd}`, divAnn, exDate, spec.div, spec.div * 1e8, currency, sourceId, `FN-DUP-${instrumentId}-${y}`]);
        }
      }
    }
    if (spec.div === 0 && spec.oldDivYear) {
      // 有历史分红记录但近 12 个月无实施分红 -> verifiedZero = true -> R04 明确判 FAIL。
      await client.query(`
        INSERT INTO fundamental.corporate_actions
          (instrument_id, action_type, fiscal_period_end, announced_at, ex_date, status, cash_per_share_pre_tax,
           stock_dividend_ratio, capitalization_ratio, total_cash_amount, currency_code, source_id, source_key)
        VALUES($1, 'dividend', $2::date, $3::date, $4::date, '实施', 0.2, 0, 0, 20000000, $5, $6, $7)`,
      [instrumentId, `${spec.oldDivYear}-12-31`, `${spec.oldDivYear + 1}-05-01`, `${spec.oldDivYear + 1}-06-15`, currency, sourceId, `FN-OLD-${instrumentId}`]);
    }

    mapByKey[spec.key] = { ...spec, companyId, instrumentId };
    instrumentIds.push(instrumentId);
  }

  await pbProjectionRepository.rebuildProjectionRange({
    market,
    fromDate: '2016-11-18',
    toDate: AS_OF,
    months: pbProjectionRepository.monthsBetween('2016-11-18', AS_OF),
    instrumentIds,
  }, client);

  return { mapByKey, instrumentIds };
}

async function runModeScreen(enabled, args) {
  const prevEn = process.env.SCREEN_FUNNEL_ENABLED;
  const prevMin = process.env.SCREEN_FUNNEL_MIN_UNIVERSE;
  try {
    process.env.SCREEN_FUNNEL_ENABLED = enabled ? '1' : '0';
    process.env.SCREEN_FUNNEL_MIN_UNIVERSE = '1';
    service.resetScreenStateForTests();
    return await service.screenStocksRealtime(args);
  } finally {
    if (prevEn === undefined) delete process.env.SCREEN_FUNNEL_ENABLED; else process.env.SCREEN_FUNNEL_ENABLED = prevEn;
    if (prevMin === undefined) delete process.env.SCREEN_FUNNEL_MIN_UNIVERSE; else process.env.SCREEN_FUNNEL_MIN_UNIVERSE = prevMin;
  }
}

async function verifyMarketStrategyEquivalence(market, strategyCode, specs) {
  const label = `${market}/${strategyCode}`;
  // 1. 全量基线（漏斗关闭）
  const prevEn = process.env.SCREEN_FUNNEL_ENABLED;
  const prevMin = process.env.SCREEN_FUNNEL_MIN_UNIVERSE;
  try {
    process.env.SCREEN_FUNNEL_ENABLED = '0';
    process.env.SCREEN_FUNNEL_MIN_UNIVERSE = '1';
    service.resetScreenStateForTests();
    const basePage1 = await service.screenStocksRealtime({ market, asOfDate: AS_OF, strategyCode, limit: 50, offset: 0 });
    const baseFail = await service.screenStocksRealtime({ market, asOfDate: AS_OF, strategyCode, limit: 50, offset: 0, filterStatus: 'FAIL' });
    const baseDetails = {};
    for (const spec of specs) {
      baseDetails[spec.code] = await service.screenStockRealtime({ market, asOfDate: AS_OF, strategyCode, code: spec.code });
    }

    // 2. 漏斗模式（开启且阈值置 1 强制走多阶段漏斗）
    process.env.SCREEN_FUNNEL_ENABLED = '1';
    process.env.SCREEN_FUNNEL_MIN_UNIVERSE = '1';
    service.resetScreenStateForTests();
    const funnelPage1 = await service.screenStocksRealtime({ market, asOfDate: AS_OF, strategyCode, limit: 50, offset: 0 });
    const funnelFail = await service.screenStocksRealtime({ market, asOfDate: AS_OF, strategyCode, limit: 50, offset: 0, filterStatus: 'FAIL' });
    const funnelDetails = {};
    for (const spec of specs) {
      funnelDetails[spec.code] = await service.screenStockRealtime({ market, asOfDate: AS_OF, strategyCode, code: spec.code });
    }

    deepEq(funnelPage1.quality, basePage1.quality, `${label}: quality 必须逐字段零差异`);
    deepEq(funnelPage1.industryIdentityCounts, basePage1.industryIdentityCounts, `${label}: industryIdentityCounts 必须零差异`);
    deepEq(funnelPage1.portfolio, basePage1.portfolio, `${label}: portfolio 30 席与权重必须零差异`);
    deepEq(
      funnelPage1.candidates.map(stripDetailMarketDays),
      basePage1.candidates.map(stripDetailMarketDays),
      `${label}: Page 1 candidates 必须逐字段零差异`,
    );
    deepEq(
      funnelFail.candidates.map(stripDetailMarketDays),
      baseFail.candidates.map(stripDetailMarketDays),
      `${label}: filterStatus=FAIL 按需水合后必须与全市场逐字段零差异`,
    );
    for (const spec of specs) {
      deepEq(
        stripDetailMarketDays(funnelDetails[spec.code].candidate),
        stripDetailMarketDays(baseDetails[spec.code].candidate),
        `${label} 单股 ${spec.code} (${spec.key}) 详情必须逐字段零差异`,
      );
    }
    ok(funnelPage1.coverage && funnelPage1.coverage.funnel && funnelPage1.coverage.funnel.enabled === true,
      `${label}: 漏斗模式必须记录 funnel 阶段诊断统计`);
  } finally {
    if (prevEn === undefined) delete process.env.SCREEN_FUNNEL_ENABLED; else process.env.SCREEN_FUNNEL_ENABLED = prevEn;
    if (prevMin === undefined) delete process.env.SCREEN_FUNNEL_MIN_UNIVERSE; else process.env.SCREEN_FUNNEL_MIN_UNIVERSE = prevMin;
  }
}

async function verifyFunnelSqlNarrowing(cnFixture, hkFixture) {
  const prevEn = process.env.SCREEN_FUNNEL_ENABLED;
  const prevMin = process.env.SCREEN_FUNNEL_MIN_UNIVERSE;
  const calls = { equity: [], div: [], pb: [], profits: [], ttm: [], annDiv: [] };
  const orig = {
    loadEquityFacts: repo.loadEquityFacts,
    loadDividendWindow: repo.loadDividendWindow,
    loadPbWindow: repo.loadPbWindow,
    loadAnnualProfits: repo.loadAnnualProfits,
    loadTtmInputs: repo.loadTtmInputs,
    loadAnnualDividends: repo.loadAnnualDividends,
  };
  repo.loadEquityFacts = async (args, tx) => { calls.equity.push((args.companyIds || []).map(Number)); return orig.loadEquityFacts.call(repo, args, tx); };
  repo.loadDividendWindow = async (args, tx) => { calls.div.push((args.instrumentIds || []).map(Number)); return orig.loadDividendWindow.call(repo, args, tx); };
  repo.loadPbWindow = async (args, tx) => { calls.pb.push((args.instrumentIds || []).map(Number)); return orig.loadPbWindow.call(repo, args, tx); };
  repo.loadAnnualProfits = async (args, tx) => { calls.profits.push((args.companyIds || []).map(Number)); return orig.loadAnnualProfits.call(repo, args, tx); };
  repo.loadTtmInputs = async (args, tx) => { calls.ttm.push((args.companyIds || []).map(Number)); return orig.loadTtmInputs.call(repo, args, tx); };
  repo.loadAnnualDividends = async (args, tx) => { calls.annDiv.push((args.companyIds || []).map(Number)); return orig.loadAnnualDividends.call(repo, args, tx); };
  try {
    process.env.SCREEN_FUNNEL_ENABLED = '1';
    process.env.SCREEN_FUNNEL_MIN_UNIVERSE = '1';
    service.resetScreenStateForTests();
    // 仅测试主漏斗阶段（limit=1 只拿首条 PASS，避免 Page 1 附带非 PASS 行触发水合干扰计数）。
    const cnRes = await service.screenStocksRealtime({
      market: 'CN', asOfDate: AS_OF, strategyCode: 'investment_essentials_adapted_v2', limit: 1, offset: 0,
    });
    const m = cnFixture.mapByKey;
    const allDivIds = new Set(calls.div.flat());
    const allPbIds = new Set(calls.pb.flat());
    const allProfitCids = new Set(calls.profits.flat());
    const allAnnDivCids = new Set(calls.annDiv.flat());

    ok(!allDivIds.has(m.fail_s1_prod.instrumentId), 'CN Stage 1 FAIL 标的不得进入 loadDividendWindow');
    ok(!allPbIds.has(m.fail_s1_prod.instrumentId), 'CN Stage 1 FAIL 标的不得进入 loadPbWindow');
    ok(!allProfitCids.has(m.fail_s1_prod.companyId), 'CN Stage 1 FAIL 标的不得进入 loadAnnualProfits');
    ok(!allDivIds.has(m.fail_s2_eq.instrumentId), 'CN Stage 2 R05 FAIL 标的不得进入 loadDividendWindow');
    ok(!allPbIds.has(m.fail_s2_eq.instrumentId), 'CN Stage 2 R05 FAIL 标的不得进入 loadPbWindow');
    ok(!allPbIds.has(m.fail_s3_div.instrumentId), 'CN Stage 3 R04 FAIL 标的不得进入 loadPbWindow');
    ok(!allAnnDivCids.has(m.fail_s4_pb.companyId), 'CN Stage 4 R02 FAIL 标的不得进入 loadAnnualDividends');
    ok(!allAnnDivCids.has(m.risk_only.companyId), 'CN RISK 标的不得进入 loadAnnualDividends');
    ok(allAnnDivCids.has(m.pass_pb.companyId) && allAnnDivCids.has(m.pass_anom.companyId), 'CN PASS 标的必须进入 loadAnnualDividends');
    // ST + R05 FAIL 必须判 FAIL（支配 RISK），纯停牌必须判 RISK。
    const riskFailDetail = await service.screenStockRealtime({
      market: 'CN', asOfDate: AS_OF, strategyCode: 'investment_essentials_adapted_v2', code: m.risk_fail_eq.code,
    });
    eq(riskFailDetail.candidate.filterStatus, 'FAIL', 'ST + R05 FAIL 必须保持 FAIL 支配 RISK');
    const riskOnlyDetail = await service.screenStockRealtime({
      market: 'CN', asOfDate: AS_OF, strategyCode: 'investment_essentials_adapted_v2', code: m.risk_only.code,
    });
    eq(riskOnlyDetail.candidate.filterStatus, 'RISK', '其余规则通过的停牌标的必须保持 RISK');
    ok(!cnRes.portfolio.members.some(item => item.code === m.pass_anom.code), '年度利润异常的 PASS 标的必须被组合排除');

    // HK 漏斗收窄探针
    calls.equity = []; calls.div = []; calls.pb = []; calls.profits = []; calls.ttm = []; calls.annDiv = [];
    service.resetScreenStateForTests();
    await service.screenStocksRealtime({
      market: 'HK', asOfDate: AS_OF, strategyCode: 'investment_essentials_adapted_v2', limit: 1, offset: 0,
    });
    const hm = hkFixture.mapByKey;
    const hkPbIds = new Set(calls.pb.flat());
    const hkAnnDivCids = new Set(calls.annDiv.flat());
    ok(!hkPbIds.has(hm.hk_fail_s1.instrumentId), 'HK Stage 1 FAIL 标的不得进入 loadPbWindow');
    ok(!hkPbIds.has(hm.hk_fail_s2.instrumentId), 'HK Stage 2 R05 FAIL 标的不得进入 loadPbWindow');
    ok(!hkPbIds.has(hm.hk_fail_s3.instrumentId), 'HK Stage 3 R04 FAIL 标的不得进入 loadPbWindow');
    ok(hkAnnDivCids.has(hm.hk_pass_mar.companyId), 'HK 非 12-31 财年 PASS 标的必须进入 loadAnnualDividends');
    ok(!hkAnnDivCids.has(hm.hk_na_fx.companyId), 'HK NOT_APPLICABLE 标的不得进入 loadAnnualDividends');

    // Graham loadEquityFacts 收窄 + Tushare raw_payload 回退验证
    calls.equity = [];
    service.resetScreenStateForTests();
    const hkGraham = await service.screenStocksRealtime({
      market: 'HK', asOfDate: AS_OF, strategyCode: 'graham_net_net_v1', limit: 50, offset: 0,
    });
    const grahamEqCids = new Set(calls.equity.flat());
    ok(grahamEqCids.has(hm.hk_graham_nullpb.companyId), 'Graham 必须为 PB 为空的标的查净资产回退');
    ok(!grahamEqCids.has(hm.hk_pass_mar.companyId), 'Graham 不得为已有源站 PB 的标的重复查全市场净资产');
    const nullPbRow = hkGraham.candidates.find(c => c.code === hm.hk_graham_nullpb.code);
    ok(nullPbRow && nullPbRow.currentPb === 0.5, `Graham PB 空值回退结果应为 0.5（实得 ${nullPbRow && nullPbRow.currentPb}）`);
    eq(nullPbRow.filterStatus, 'PASS', 'Graham NCAV > 市值标的必须通过');

    // CN Graham：校验 Tushare raw_payload 回退在无条件去掉 LATERAL raw_payload 后依然生效，且 PB>1 的低估股不被误剪
    service.resetScreenStateForTests();
    const cnGraham = await service.screenStocksRealtime({
      market: 'CN', asOfDate: AS_OF, strategyCode: 'graham_net_net_v1', limit: 50, offset: 0,
    });
    const tushareFallbackRow = cnGraham.candidates.find(c => c.code === m.pass_edge_pb.code);
    ok(tushareFallbackRow && tushareFallbackRow.filterStatus === 'PASS'
      && tushareFallbackRow.detail && tushareFallbackRow.detail.graham
      && Number(tushareFallbackRow.detail.graham.currentAssets) === 9e10,
    'CN Graham 宽表与 facts 均空时必须仍能按主键回表读取 Tushare raw_payload 流动科目');

    // 并行 getMarkets 验证
    const marketsRes = await service.getMarkets({ strategyCode: 'investment_essentials_adapted_v2' });
    eq(marketsRes.markets.length, 2, '并行 getMarkets 必须返回 CN 与 HK 两个市场');
    eq(marketsRes.markets[0].market, 'CN', '并行 getMarkets 必须保持 CN 在前');
    eq(marketsRes.markets[1].market, 'HK', '并行 getMarkets 必须保持 HK 在后');
  } finally {
    Object.assign(repo, orig);
    if (prevEn === undefined) delete process.env.SCREEN_FUNNEL_ENABLED; else process.env.SCREEN_FUNNEL_ENABLED = prevEn;
    if (prevMin === undefined) delete process.env.SCREEN_FUNNEL_MIN_UNIVERSE; else process.env.SCREEN_FUNNEL_MIN_UNIVERSE = prevMin;
  }
}

async function main() {
  const client = new Client(testDatabaseConfig());
  await client.connect();
  try {
    await cleanup(client);
    const lix = (await client.query(`SELECT source_id FROM ops.data_sources WHERE source_code = 'lixinger_official' LIMIT 1`)).rows[0];
    const ts = (await client.query(`SELECT source_id FROM ops.data_sources WHERE source_code = 'tushare' LIMIT 1`)).rows[0];
    assert.ok(lix && ts, '测试库缺少 lixinger_official 或 tushare 数据源');
    const cnFixture = await seedMarketFixture(client, 'CN', CN_SPECS, Number(lix.source_id), Number(ts.source_id));
    const hkFixture = await seedMarketFixture(client, 'HK', HK_SPECS, Number(lix.source_id), Number(ts.source_id));

    await verifyMarketStrategyEquivalence('CN', 'investment_essentials_adapted_v2', CN_SPECS);
    await verifyMarketStrategyEquivalence('CN', 'investment_essentials_adapted_v1', CN_SPECS);
    await verifyMarketStrategyEquivalence('HK', 'investment_essentials_adapted_v2', HK_SPECS);
    await verifyMarketStrategyEquivalence('HK', 'investment_essentials_adapted_v1', HK_SPECS);
    await verifyFunnelSqlNarrowing(cnFixture, hkFixture);

    console.log(`stock-selection-funnel-equivalence.test.js passed (${checks} checks)`);
  } finally {
    await cleanup(client).catch(() => {});
    await client.end().catch(() => {});
    service.resetScreenStateForTests();
  }
}

main().then(() => process.exit(0)).catch(error => {
  console.error(error && error.stack ? error.stack : error);
  process.exit(1);
});

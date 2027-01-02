// 反馈 #330 回归：个股分析的实际控制人展示。
// 1) 纯逻辑：主档采集值优先，缺省回退公司事实库当前控制人；空值标为「尚未披露」，不误判成「无实际控制人」；
// 2) 隔离库：loadAnalysisInputs 必须带回 core.company_controllers 的当前控制人（风语筑 603466.SH 同类场景）。
'use strict';
const assert = require('assert');
const { Client } = require('pg');
const { testDatabaseConfig } = require('./lib/testDatabase');
const stockValuation = require('../domain/stockValuation');
const stockAnalysisRepository = require('../repositories/stockAnalysisRepository');

let checks = 0;
const ok = (condition, message) => { assert.ok(condition, message); checks += 1; };
const eq = (actual, expected, message) => { assert.strictEqual(actual, expected, message); checks += 1; };

const MINIMAL_FACTS = {
  income: [{ end_date: '20251231', ann_date: '20260301', n_income_attr_p: 100, n_income: 100 }],
  balance: [{ end_date: '20251231', ann_date: '20260301', total_assets: 1000, total_hldr_eqy_exc_min_int: 500 }],
  indicators: [{ end_date: '20251231', ann_date: '20260301', roe: 10, roa: 5 }],
  cashflow: [], dividends: [], forecasts: [], valuations: [], events: [],
};
function analysisOf(meta) {
  return stockValuation.buildAnalysis(Object.assign({ meta }, MINIMAL_FACTS), { today: '20270102' });
}

async function run() {
  // ---------- 一、纯逻辑：实际控制人四态 ----------
  {
    // 1) 主档 raw_data.actual_controller 有值 → 原样使用（已披露）
    const fetched = analysisOf({
      ts_code: '600519.SH', name: '贵州茅台',
      data: { actual_controller: { name: '贵州省国资委', type: '国资', source: '理杏仁官方' } },
    }).actual_controller;
    eq(fetched.name, '贵州省国资委', '主档采集值必须优先展示');
    eq(fetched.type, '国资', '主档采集的类型必须保留');
    eq(fetched.status, 'fetched', '有名称的实际控制人状态为已披露');

    // 2) 主档没有 → 回退公司事实库（公司级控制人表）—— 反馈 #330 的核心场景
    const fromFacts = analysisOf({
      ts_code: '603466.SH', name: '风语筑',
      data: {},
      controller_name: '辛浩鹰;李晖', controller_type: '自然人', controller_updated_at: '2026-12-30',
    }).actual_controller;
    eq(fromFacts.name, '辛浩鹰;李晖', '主档缺失时必须用公司事实库的实际控制人补齐');
    eq(fromFacts.type, '自然人', '公司事实库的控制人类型必须展示');
    eq(fromFacts.status, 'fetched', '公司事实库有值也属已披露');
    ok(/公司事实库/.test(fromFacts.source || ''), '必须标明来源是公司事实库');

    // 3) 明确无实际控制人 → no_controller，不当作缺失
    const noController = analysisOf({
      ts_code: '000002.SZ', name: '示例公司', data: {},
      controller_name: '无', controller_type: '无实际控制人',
    }).actual_controller;
    eq(noController.status, 'no_controller', '明确无实际控制人必须单列状态');
    eq(noController.name, '无实际控制人', '「无」必须展示为「无实际控制人」');
    eq(noController.type, '无实际控制人', '无实际控制人的类型必须归一');

    // 4) 两边都为空 → 尚未披露（不能当成无实际控制人）
    const missing = analysisOf({
      ts_code: '600000.SH', name: '示例公司', data: {},
    }).actual_controller;
    eq(missing.name, '', '尚未披露时名称必须留空');
    eq(missing.status, 'not_disclosed', '空字段必须标记为尚未披露而不是无实际控制人');
    ok(missing.status !== 'no_controller', '空值不得被直接解释为无实际控制人');

    // 5) 上游失败标记必须传递到展示
    const failed = analysisOf({
      ts_code: '600001.SH', name: '示例公司',
      data: { actual_controller: { name: '', type: '', source: '', status: 'failed' } },
    }).actual_controller;
    eq(failed.status, 'failed', '上游获取失败的状态必须如实传递');
  }

  // ---------- 二、隔离库：分析输入查询带回公司事实库控制人 ----------
  {
    const client = new Client({ ...testDatabaseConfig(), connectionTimeoutMillis: 10000 });
    await client.connect();
    try {
      await client.query('BEGIN');
      const code = '990330.SH';
      const instrument = await client.query(
        `INSERT INTO core.instruments(canonical_code,name,asset_class,market,exchange_code,currency_code,list_date,raw_data)
         VALUES($1,'反馈330夹具','stock','CN','SSE','CNY',DATE '2015-01-05','{}'::jsonb) RETURNING instrument_id`,
        [code],
      );
      const instrumentId = Number(instrument.rows[0].instrument_id);
      const company = await client.query(
        `INSERT INTO core.companies(legal_name,short_name,country_code) VALUES($1,$2,'CN') RETURNING company_id`,
        ['反馈330夹具股份有限公司', '反馈330夹具'],
      );
      const companyId = Number(company.rows[0].company_id);
      await client.query(
        `INSERT INTO core.company_instruments(company_id,instrument_id,relation_type) VALUES($1,$2,'issued_by')`,
        [companyId, instrumentId],
      );
      await client.query(
        `INSERT INTO core.company_controllers(company_id,controller_name,controller_type,is_current,announced_at)
         VALUES($1,'辛浩鹰;李晖','自然人',true,DATE '2026-12-30')`,
        [companyId],
      );
      const loaded = await stockAnalysisRepository.loadAnalysisInputs({ tsCode: code }, client);
      eq(loaded.meta.controller_name, '辛浩鹰;李晖', '分析输入必须带回公司事实库当前实际控制人名称');
      eq(loaded.meta.controller_type, '自然人', '分析输入必须带回公司事实库实际控制人类型');
      eq(loaded.meta.controller_updated_at, '2026-12-30', '分析输入必须带回实际控制人的公告日期');

      // 展示层联动：拿这条真实查询结果直接构建分析对象
      const controller = stockValuation.buildAnalysis(Object.assign({ meta: loaded.meta }, MINIMAL_FACTS), { today: '20270102' }).actual_controller;
      eq(controller.name, '辛浩鹰;李晖', '查询到的控制人必须进入分析展示');
      eq(controller.status, 'fetched', '真实库有值时必须标记为已披露');
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      await client.end().catch(() => {});
    }
  }

  console.log(`OK feedback-330-controller: ${checks} 项实际控制人状态与公司事实库回退通过`);
}

run().catch((error) => {
  console.error(error && (error.stack || error.message));
  process.exit(1);
});

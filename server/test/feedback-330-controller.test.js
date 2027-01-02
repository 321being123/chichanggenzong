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

    // 4) 两边都为空且没有任何采集状态 → 从未采集（不能当成无实际控制人，也不冒充尚未披露）
    const neverCollected = analysisOf({
      ts_code: '600000.SH', name: '示例公司', data: {},
    }).actual_controller;
    eq(neverCollected.name, '', '未采集时名称必须留空');
    eq(neverCollected.status, 'never_collected', '没有采集痕迹的空字段必须标为从未采集');
    ok(neverCollected.status !== 'no_controller', '空值不得被直接解释为无实际控制人');

    // 5) 明确尚未披露 / 空响应 / 上游失败必须各归其类（反馈 F-05：不能再一律按尚未披露）
    for (const status of ['not_disclosed', 'empty_response', 'failed']) {
      const row = analysisOf({
        ts_code: '600001.SH', name: '示例公司',
        data: { actual_controller: { name: '', type: '', source: '', status } },
      }).actual_controller;
      eq(row.status, status, `上游状态 ${status} 必须原样传递到展示`);
    }

    // 6) 上游只给「无实际控制人」类型、名称为空时：适配器不能丢事实
    const { mapCnActualController } = require('../dataAccess/adapters/lixingerDatasetAdapter');
    const byType = mapCnActualController({ actualControllerName: '', actualControllerTypes: ['无实际控制人'] });
    ok(byType, '只有无实际控制人类型、名称为空时也必须产出事实，不能当空丢弃');
    eq(byType.name, '无实际控制人', '缺名称时按类型归一为无实际控制人');
    eq(byType.type, '无实际控制人', '无实际控制人的类型必须归一');
    eq(mapCnActualController({ actualControllerName: '', actualControllerTypes: [] }), null,
      '既无名称也无无实际控制人类型的空记录才应丢弃');
    // 反馈 F-05（第二轮）：官方枚举 none 与中文同判据；历史 raw_data 只有类型没有姓名也要识别为明确无实际控制人。
    const noneType = mapCnActualController({ actualControllerName: '', actualControllerTypes: ['none'] });
    ok(noneType, '只给类型 none、名称为空时也必须产出明确无实际控制人事实');
    eq(noneType.name, '无实际控制人', 'none 类型必须归一为无实际控制人');
    const rawTypeOnly = analysisOf({
      ts_code: '600003.SH', name: '示例公司',
      data: { actual_controller: { name: '', type: '无实际控制人' } },
    }).actual_controller;
    eq(rawTypeOnly.status, 'no_controller', '历史 raw_data 只有无实际控制人类型无姓名时必须判为明确无实际控制人');
    const rawNone = analysisOf({
      ts_code: '600004.SH', name: '示例公司',
      data: { actual_controller: { name: '', controller_types: ['none'] } },
    }).actual_controller;
    eq(rawNone.status, 'no_controller', '历史 raw_data 类型为 none 且无姓名时必须判为明确无实际控制人');

    // 7) 反馈 F-05（第二轮）：只有股票代码的空壳画像不能证明未披露；批量解析必须跳过它。
    const lxPath = require.resolve('../services/lixingerOfficial');
    const adPath = require.resolve('../dataAccess/adapters/lixingerDatasetAdapter');
    const origLx = require.cache[lxPath];
    const origAd = require.cache[adPath];
    const lxReal = require('../services/lixingerOfficial');
    require.cache[lxPath] = { id: lxPath, filename: lxPath, loaded: true, exports: { ...lxReal,
      callEndpoint: async () => ({ rows: [
        { stockCode: '600000' }, // 仅代码：不足以判定未披露
        { stockCode: '600001', companyName: '某某股份', actualControllerName: '张三', actualControllerTypes: ['individual'] },
        { stockCode: '600002', companyName: '无主股份', actualControllerTypes: ['none'] },
      ], rawRecordId: 7 }) } };
    delete require.cache[adPath];
    try {
      const adapter = require('../dataAccess/adapters/lixingerDatasetAdapter');
      const rows = await adapter.resolveCnActualControllers({ codes: ['600000.SH', '600001.SH', '600002.SH'] });
      const shellRow = rows.find(row => row.code === '600000.SH');
      eq(shellRow === undefined, true, '只有股票代码的空壳画像不得产出「尚未披露」记录');
      const noneRow = rows.find(row => row.code === '600002.SH');
      ok(noneRow && noneRow.name === '无实际控制人', '类型 none 无名称必须产出明确无实际控制人事实');
      ok(!rows.some(row => row.status === 'not_disclosed'), '这些画像都带公司名之外的确定证据，不得误判成尚未披露');
    } finally {
      if (origLx) require.cache[lxPath] = origLx; else delete require.cache[lxPath];
      if (origAd) require.cache[adPath] = origAd; else delete require.cache[adPath];
    }
  }

  // ---------- 一（续）、解析结果六态（不连库：按缓存替换方式注入上游返回） ----------
  {
    const mdPath = require.resolve('../dataAccess/marketDatasets');
    const annPath = require.resolve('../dataAccess/adapters/announcementSourceAdapter');
    const saPath = require.resolve('../services/stockAnalysis');
    const orig = { md: require.cache[mdPath], ann: require.cache[annPath], sa: require.cache[saPath] };
    let mode = 'not_disclosed';
    const mdReal = require('../dataAccess/marketDatasets');
    const annReal = require('../dataAccess/adapters/announcementSourceAdapter');
    require.cache[mdPath] = { id: mdPath, filename: mdPath, loaded: true, exports: { ...mdReal,
      readActualControllers: async () => {
        if (mode === 'not_disclosed') return [{ code: '603466.SH', name: '', type: '', status: 'not_disclosed' }];
        if (mode === 'type_only') return [{ code: '603466.SH', name: '', type: '无实际控制人', source_code: 'lixinger_official' }];
        if (mode === 'none_type') return [{ code: '603466.SH', name: '', type: 'none', controller_types: ['none'], source_code: 'lixinger_official' }];
        if (mode === 'failed') throw new Error('upstream 502');
        return [];
      } } };
    require.cache[annPath] = { id: annPath, filename: annPath, loaded: true, exports: { ...annReal,
      fetchActualController: async () => null } };
    delete require.cache[saPath];
    try {
      const sa = require('../services/stockAnalysis');
      mode = 'not_disclosed';
      eq((await sa.resolveActualControllerOutcome('603466.SH', null)).status, 'not_disclosed', '画像存在但无控制人字段必须判为明确尚未披露');
      mode = 'empty';
      eq((await sa.resolveActualControllerOutcome('603466.SH', null)).status, 'empty_response', '接口正常但无任何记录必须判为空响应，不能冒充尚未披露');
      mode = 'failed';
      eq((await sa.resolveActualControllerOutcome('603466.SH', null)).status, 'failed', '上游报错必须判为失败');
      mode = 'type_only';
      const byType = await sa.resolveActualControllerOutcome('603466.SH', null);
      eq(byType.status, 'no_controller', '只给无实际控制人类型、名称为空时必须判为明确无实际控制人');
      eq(byType.controller.name, '无实际控制人', '缺名称时按无实际控制人补齐名称');
      mode = 'none_type';
      const byNone = await sa.resolveActualControllerOutcome('603466.SH', null);
      eq(byNone.status, 'no_controller', '只给类型 none、名称为空时也必须判为明确无实际控制人');
      eq(byNone.controller.name, '无实际控制人', 'none 类型缺名称时按无实际控制人补齐');
    } finally {
      if (orig.md) require.cache[mdPath] = orig.md; else delete require.cache[mdPath];
      if (orig.ann) require.cache[annPath] = orig.ann; else delete require.cache[annPath];
      if (orig.sa) require.cache[saPath] = orig.sa; else delete require.cache[saPath];
    }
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

const assert = require('assert');
const { pool } = require('../db/connection');
const repo = require('../repositories/marketYieldRepository');
const original = pool.query;
const originalConnect = pool.connect;
const calls = [];
const txLog = [];
let failNextRevisionBump = false;
const recordQuery = async (sql, params) => {
  const s = String(sql || '').trim();
  if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(s)) {
    txLog.push(s.toUpperCase());
    return { rows: [] };
  }
  if (failNextRevisionBump && /ops\.dataset_revisions/i.test(s)) {
    failNextRevisionBump = false;
    throw new Error('INJECTED_REVISION_FAILURE');
  }
  // 事务内推进 ops.dataset_revisions 的语句单记 txLog，保持原有 SQL 参数下标断言清晰可核对。
  if (/ops\.dataset_revisions/i.test(s)) {
    txLog.push('BUMP_REVISION');
    return { rows: [{ revision: 1 }] };
  }
  calls.push({ sql, params });
  return { rowCount: 1, rows: [] };
};
pool.query = recordQuery;
pool.connect = async () => ({ query: recordQuery, release: () => {} });
(async () => {
  try {
    const sample = { workTime: '2026-10-27', tenYear: 2.5 };
    await repo.saveChinaYield(sample);
    // 来源由取数方传入：默认仍写 chinabond，理杏仁官方优先时写 lixinger_official。
    assert.deepStrictEqual(calls[0].params, [sample.workTime, sample.tenYear, JSON.stringify(sample), 'chinabond']);
    await repo.saveChinaYield(sample, 'lixinger_official');
    assert.strictEqual(calls[1].params[3], 'lixinger_official');
    calls.length = 0;
    await repo.saveChinaYield(sample);
    await repo.saveHsiMarketValuation('2026-10-27', 12, sample);
    await repo.saveHsiIndexHistory('2026-10-27', 12, sample);
    assert.match(calls[1].sql, /market\.market_valuation_daily/);
    assert.match(calls[2].sql, /market\.index_valuation_history/);
    // 恒指估值同样按来源入参：默认 hsi_official，理杏仁官方优先时写 lixinger_official。
    assert.deepStrictEqual(calls[2].params, ['2026-10-27', 12, JSON.stringify(sample), 'hsi_official', null]);
    // 中证系指数 PE 落 market_valuation_daily：沪深300 与全市场都已切理杏仁官方（总市值加权），
    // 默认来源即 lixinger_official；中证官网口径（csindex）不再写入，仅在清理旧行时按条件删除。
    // source_date 与 trade_date 复用同一个参数（$2）。
    await repo.saveCsiValuations('CSI', [
      { day: '2026-10-27', pe: 14, raw: { peg: 14 } },
      { day: '2026-10-28', pe: 15, raw: { peg: 15 } },
    ]);
    assert.match(calls[3].sql, /\('CN',\$1,\$2,\$3,\$4,\$2,\$5\),\('CN',\$6,\$7,\$8,\$9,\$7,\$10\)/);
    assert.deepStrictEqual(calls[3].params, ['CSI', '2026-10-27', 14, 'lixinger_official', '{"peg":14}', 'CSI', '2026-10-28', 15, 'lixinger_official', '{"peg":15}']);
    // 换源场景：理杏仁官方口径写入同一张表。用 pop + 重写保持调用条数不变，后面按固定下标的断言不受影响。
    calls.pop();
    await repo.saveCsiValuations('CSIALL', [{ day: '2011-08-02', pe: 16.38, raw: { mcw: 16.38 } }], 'lixinger_official');
    assert.deepStrictEqual(calls[3].params, ['CSIALL', '2011-08-02', 16.38, 'lixinger_official', '{"mcw":16.38}']);
    assert.match(calls[3].sql, /\('CN',\$1,\$2,\$3,\$4,\$2,\$5\)/);
    await repo.saveUsYieldBatch([{ day: '2026-10-27', yieldPct: 4.1, raw: { date: '20261027' } }], 'tushare_us_tycr');
    assert.match(calls[4].sql, /VALUES \('US',10,\$1,\$2,'tushare_us_tycr',\$1,\$3\)/);
    assert.deepStrictEqual(calls[4].params, ['2026-10-27', 4.1, '{\"date\":\"20261027\"}']);
    await repo.saveMoneySupply([{ month: '2026-10-01', m2: 100, row: { month: '202610' } }]);
    assert.match(calls[5].sql, /VALUES \('CN',\$1,\$2,\$3,\$4\)/);
    assert.strictEqual(calls[5].params[1], 100);
    assert.strictEqual(calls[5].params[2], 'nbs_via_tushare');
    assert.strictEqual(JSON.parse(calls[5].params[3]).m1DefinitionVersion, '2025_revised');
    // 沪深300 估值：一次取数里官方与备源可能各占一段，按行来源分组写，不能整批套一个来源。
    await repo.saveCsi300Valuations([{ day: '2026-10-28', pe: -1, pb: 2, raw: { total_mv: '0' } }]);
    assert.match(calls[6].sql, /VALUES \('CSI300','market_cap_weighted',\$1,\$2,\$3,\$4,\$5,\$6\)/);
    assert.deepStrictEqual(calls[6].params, ['2026-10-28', null, null, 2, 'tushare_index_dailybasic', '{\"total_mv\":\"0\"}']);
    calls.length = 0;
    await repo.saveCsi300Valuations([
      { day: '2026-10-27', pe: 12.9, pb: 1.3, raw: { pe_ttm: 12.9 }, source_code: 'lixinger_official' },
      { day: '2026-10-28', pe: 13.0, pb: 1.3, raw: { pe_ttm: 13.0 }, source_code: 'tushare_index_dailybasic' },
    ]);
    assert.strictEqual(calls.length, 2, '两种来源必须分两条语句写');
    assert.strictEqual(calls[0].params[4], 'lixinger_official');
    assert.strictEqual(calls[1].params[4], 'tushare_index_dailybasic');
    calls.length = 0;
    await repo.saveMoneySupply([
      { month: '2026-09-01', m2: 200, row: { month: '202609', source_code: 'lixinger_official' } },
      { month: '2026-08-01', m2: 300, row: { month: '202608' } },
    ]);
    assert.strictEqual(calls.length, 2, '货币供应也要按来源分开写');
    assert.strictEqual(calls[0].params[2], 'lixinger_official');
    assert.strictEqual(calls[1].params[2], 'nbs_via_tushare');
    calls.length = 0;
    await repo.saveMarketCap({ day: '2026-10-28', totalYi: 100, securityCount: 5000, fromUnified: true });
    assert.deepStrictEqual(calls[0].params.slice(0, 3), ['2026-10-28', 100, 5000]);
    assert.strictEqual(JSON.parse(calls[0].params[3]).upstreamUnit, 'CNY');
    await repo.saveMarketCap({ day: '2026-10-28', totalYi: 100, securityCount: 5000, fromUnified: false });
    assert.strictEqual(JSON.parse(calls[1].params[3]).upstreamUnit, '10000 CNY');
    calls.length = 0;
    // 沪深300 估值换源后水位也要按新来源取：仍按旧来源查会读不到自己的进度，每轮都做全量回填。
    await repo.readCsi300Watermark();
    assert.match(calls[0].sql, /index_code='CSI300' AND source_code=\$1/);
    assert.deepStrictEqual(calls[0].params, ['lixinger_official']);
    calls.length = 0;
    const codes = ['cn_yield', 'csi300_pe', 'csi_all_pe', 'hsi_pe', 'us_treasury_yield', 'm2', 'a_share_market_cap', 'm2_market_cap', 'graham_csi300', 'graham_csi_all'];
    for (const code of codes) await repo.readSubdatasetFreshness(code);
    assert.strictEqual(calls.length, 10);
    assert.match(calls[0].sql, /source_code IN \('chinabond','lixinger_official'\)/);
    assert.match(calls[4].sql, /source_code='tushare_us_tycr'/);
    assert.match(calls[7].sql, /data_status='normal'/);
    await assert.rejects(repo.readSubdatasetFreshness('unknown'), /未知市场周期数据集/);
    // 2026-11-03：指数 PB 与 PE 同源贯通（投资策略选股的市场准入前提）。
    // 恒指写入必须带 PB，且缺 PB 时不能把表内已有值覆盖成空。
    calls.length = 0;
    await repo.saveHsiIndexHistory('2026-10-28', 11.5, {}, 'lixinger_official', 1.23);
    assert.match(calls[0].sql, /pe_ttm,pb,source_code/);
    assert.match(calls[0].sql, /pb=COALESCE\(EXCLUDED\.pb,market\.index_valuation_history\.pb\)/);
    assert.strictEqual(calls[0].params[4], 1.23);
    // 非正数或非有限值的 PB 视为缺失，传 null 而不是 0。
    await repo.saveHsiIndexHistory('2026-10-29', 11.5, {}, 'lixinger_official', 0);
    assert.strictEqual(calls[1].params[4], null);
    // 中证系（沪深300/中证全指）写入指数估值历史：保留 PE 与 PB，同样不覆盖已有值。
    calls.length = 0;
    await repo.saveIndexValuationHistoryRows({
      indexCode: '000985',
      sourceCode: 'lixinger_official',
      rows: [
        { day: '2026-10-30', pe: 18.16, pb: 1.52, marketCap: 5e13, raw: { 'pe_ttm.mcw': 18.16, 'pb.mcw': 1.52 } },
        { day: '2026-10-31', pe: null, pb: 1.5, raw: {} },
        { day: null, pe: 1, pb: 1 },
      ],
    });
    assert.match(calls[0].sql, /market\.index_valuation_history/);
    assert.match(calls[0].sql, /pb=COALESCE\(EXCLUDED\.pb,market\.index_valuation_history\.pb\)/);
    // 列清单 8 项，VALUES 每组也必须 8 个表达式（1 个常量方法 + 7 个占位符）。
    // 2026-11-03 线上就是少写了一个占位符，PG 报 42601「INSERT has more target columns
    // than expressions」，中证系估值历史一行都没写进去，任务连续三天最终失败。
    // 这里按「列数 == 每组表达式数」做通用校验，避免下次再漏。
    const columnList = calls[0].sql.match(/\(([a-z_,]+)\)\s*VALUES/);
    assert.ok(columnList, '必须能解析出列清单');
    const columnCount = columnList[1].split(',').filter(Boolean).length;
    const valueGroups = calls[0].sql.split(/VALUES/i)[1].split(/ON CONFLICT/i)[0].match(/\([^()]*\)/g) || [];
    assert.ok(valueGroups.length >= 1, '必须能解析出 VALUES 分组');
    valueGroups.forEach((group, index) => {
      const expressions = group.slice(1, -1).split(',').filter(item => item.trim()).length;
      assert.strictEqual(expressions, columnCount, `第 ${index + 1} 组表达式数量必须等于列数 ${columnCount}`);
    });
    assert.strictEqual(calls[0].params[0], '000985');
    assert.strictEqual(calls[0].params[2], null);
    assert.strictEqual(calls[0].params[3], 5e13);
    assert.strictEqual(calls[0].params[4], 18.16);
    assert.strictEqual(calls[0].params[5], 1.52);
    // 只有 PB 没有 PE 的行也必须写：选股只需要 PB，不能因 PE 缺失丢掉整行。
    // 每行 8 个参数（indexCode, day, close, marketCap, pe, pb, sourceCode, raw），第二行起点是 8。
    assert.strictEqual(calls[0].params[9], '2026-10-31');
    assert.strictEqual(calls[0].params[12], null);
    assert.strictEqual(calls[0].params[13], 1.5);
    assert.strictEqual(calls[0].params.length, 16, '三行里缺日期的一行被丢弃，只剩两条');
    // 2026-11-22（#35 / #38）：恒指历史补传脚本必须与官方同步任务一样写 PB；
    // 市场周期浮框不得把 close=null 的日期渲染成“恒生指数：0.00点”。
    const fs = require('fs');
    const path = require('path');
    const backfill = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'backfillIndexValuationOfficial.js'), 'utf8');
    assert.match(backfill, /saveHsiIndexHistory\([\s\S]{0,200}?pb > 0 \? pb : null\)/,
      '恒指回填脚本重跑时必须把 PB 传给 saveHsiIndexHistory');
    const frontend = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'market-cycle-metrics.js'), 'utf8');
    assert.match(frontend,
      /item\.close!=null&&Number\.isFinite\(Number\(item\.close\)\)&&Number\(item\.close\)>0/,
      '指数点位浮框必须跳过空值或非正收盘价');
    // 2026-12-29 F-09：验证版本推进失败时事务确实触发 ROLLBACK，绝不静默吞错或留下部分提交。
    txLog.length = 0;
    failNextRevisionBump = true;
    await assert.rejects(() => repo.saveChinaYield(sample, 'chinabond'), /INJECTED_REVISION_FAILURE/);
    assert.ok(txLog.includes('BEGIN') && txLog.includes('ROLLBACK') && !txLog.includes('COMMIT'),
      `修订号写入失败必须完整回滚事务，实际 txLog=${JSON.stringify(txLog)}`);
    console.log('market yield repository: parameter binding, write order, and tx rollback passed');
  } finally { pool.query = original; pool.connect = originalConnect; await pool.end(); }
})().catch(error => { console.error(error); process.exitCode = 1; });

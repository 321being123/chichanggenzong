// 12.2 网关日志采集跨层回归（真库 + 临时日志文件）：
// 首次尾部初始化 → 正常读取 → 打开失败(EACCES) → 恢复 → 轮转 → 空轮询 → 全坏行 → 空轮询 → 恢复 → 部分坏行 → 恢复；
// 全程回读游标水位、分钟行覆盖状态与健康页文案；并验证运行汇总不把事件循环行混入请求缺失率。
// 连不上本地 PostgreSQL 时明确标记跳过（不视为通过）。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Client } = require('pg');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });
process.env.SITE_ANALYTICS_SECRET = process.env.SITE_ANALYTICS_SECRET || 'a'.repeat(32);

const baseMinuteMs = Math.floor((Date.now() - 2 * 3600 * 1000) / 60000) * 60000;
const ts = (minuteOffset, secondOffset = 0) =>
  new Date(baseMinuteMs + minuteOffset * 60000 + secondOffset * 1000).toISOString();

const line = (iso, seconds = 0.05, url = '/api/data/demo', status = 200) =>
  `${iso} rid=abc123 "GET ${url} HTTP/2.0" status=${status} request_time=${seconds} upstream_connect_time=0.001 upstream_response_time=${seconds} bytes=10 gzip_ratio=- protocol=http/2 ssl_protocol=- ssl_session_reused=-`;

(async () => {
  const baseConfig = {
    host: process.env.PGHOST || 'localhost',
    port: Number(process.env.PGPORT || 5432),
    user: process.env.PGUSER || 'postgres',
    password: process.env.PGPASSWORD || '',
  };
  const tmpDb = 'portfolio_test_nginx_' + Date.now();
  const admin = new Client(Object.assign({}, baseConfig, { database: process.env.PGDATABASE || 'portfolio' }));
  admin.on('error', () => {});
  try {
    await admin.connect();
  } catch (error) {
    console.log('--- 网关日志采集跨层回归 ---');
    console.log('SKIP：本地 PostgreSQL 不可用（' + error.message + '），本文件未验证。');
    process.exit(0);
  }
  await admin.query('CREATE DATABASE ' + tmpDb);
  process.env.PGDATABASE = tmpDb;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nginx-collector-'));
  const logPath = path.join(tmpDir, 'access.log');
  process.env.NGINX_ACCESS_LOG_PATH = logPath;
  let passed = 0;
  try {
    fs.writeFileSync(logPath, line(ts(0, 0)) + '\n' + line(ts(0, 1)) + '\n');
    const db = require('../db');
    await db.runMigrations();
    const collector = require('../services/nginxRuntimeCollector');
    const repository = require('../repositories/siteAnalyticsRepository');
    const { pool } = require('../db/connection');
    const readCursor = async () => {
      const r = await pool.query("SELECT last_error, cursor_payload FROM ops.sync_cursors WHERE scope_key='site_analytics:nginx' AND dataset_code='access_log'");
      return r.rows[0] || {};
    };
    const readRows = async () => {
      const r = await pool.query("SELECT route_key, coverage_status, request_count, duration_buckets FROM ops.site_runtime_minute WHERE layer='nginx' ORDER BY runtime_id");
      return r.rows;
    };
    const step = (name) => { passed++; console.log('  ✓ ' + name); };

    // 1. 首次：从尾部初始化，不伪装成已采集
    const first = await collector.collectNginxRuntime();
    assert.strictEqual(first.status, 'initialized_at_tail');
    let cursor = await readCursor();
    assert.strictEqual(cursor.cursor_payload.status, 'initialized_at_tail');
    assert.strictEqual(Number(cursor.cursor_payload.offset), fs.statSync(logPath).size);
    step('首次从文件尾部初始化');

    // 2. 正常读取：写入完整分钟行，状态 ok
    fs.appendFileSync(logPath, line(ts(1, 0)) + '\n');
    const ok1 = await collector.collectNginxRuntime();
    assert.strictEqual(ok1.status, 'ok');
    assert.strictEqual(ok1.processed, 1);
    cursor = await readCursor();
    assert.strictEqual(cursor.cursor_payload.status, 'ok');
    assert.strictEqual(Number(cursor.cursor_payload.generation), 0);
    let rows = await readRows();
    assert.ok(rows.some(r => r.coverage_status === 'complete' && Number(r.request_count) === 1), '正常读取必须产生完整覆盖的分钟行');
    step('正常读取并写入完整分钟行');

    // 3. 打开失败（文件属性可读但 openSync 报 EACCES）：状态设为不可读，偏移不变，不得保持 ok
    const beforeFail = Number((await readCursor()).cursor_payload.offset);
    fs.appendFileSync(logPath, line(ts(2, 0)) + '\n');
    const realOpenSync = fs.openSync;
    fs.openSync = () => { const err = new Error('EACCES: permission denied'); err.code = 'EACCES'; throw err; };
    let failed;
    try { failed = await collector.collectNginxRuntime(); } finally { fs.openSync = realOpenSync; }
    assert.strictEqual(failed.status, 'unavailable');
    cursor = await readCursor();
    assert.strictEqual(cursor.cursor_payload.status, 'unavailable', '打开失败后游标状态必须是不可读，不能停在 ok');
    assert.ok(String(cursor.cursor_payload.statusError || '').includes('EACCES'), '必须记录不可读原因');
    assert.strictEqual(Number(cursor.cursor_payload.offset), beforeFail, '打开失败不得推进读取偏移');
    step('打开失败留痕且不推进偏移');

    // 4. 恢复：后续正常读取回到 ok
    const recovered = await collector.collectNginxRuntime();
    assert.strictEqual(recovered.status, 'ok');
    assert.strictEqual(recovered.processed, 1);
    cursor = await readCursor();
    assert.strictEqual(cursor.cursor_payload.status, 'ok');
    assert.strictEqual(cursor.cursor_payload.statusError, undefined, '恢复后清掉旧的不可读原因');
    step('不可读恢复后回到正常');

    // 5. 轮转：旧文件尾部未核对 → 状态持续为 rotated_gap，分钟行标为不完整
    fs.renameSync(logPath, logPath + '.1');
    fs.writeFileSync(logPath, line(ts(3, 0)) + '\n');
    const rotated = await collector.collectNginxRuntime();
    assert.strictEqual(rotated.status, 'rotated_gap');
    cursor = await readCursor();
    assert.strictEqual(Number(cursor.cursor_payload.generation), 1);
    assert.strictEqual(cursor.cursor_payload.status, 'rotated_gap');
    assert.strictEqual(cursor.cursor_payload.gapKind, 'rotated');
    rows = await readRows();
    const lastRow = rows[rows.length - 1];
    assert.ok(lastRow && lastRow.coverage_status === 'partial', '轮转后的分钟行必须标为不完整');
    step('轮转后状态持续为缺口且分钟行标为不完整');

    // 6. 空轮询不得把轮转缺口洗成 ok
    const emptyAfterRotate = await collector.collectNginxRuntime();
    assert.strictEqual(emptyAfterRotate.status, 'rotated_gap');
    cursor = await readCursor();
    assert.strictEqual(cursor.cursor_payload.status, 'rotated_gap');
    assert.strictEqual(cursor.cursor_payload.gapKind, 'rotated');
    assert.ok(cursor.last_error && cursor.last_error.includes('轮转'), '空轮询后轮转提示仍必须保留');
    step('空轮询不清除轮转缺口');

    // 7. 全坏行：状态为 partial 且保留缺口；空轮询不覆盖
    fs.appendFileSync(logPath, 'not a valid log line\n');
    const allBad = await collector.collectNginxRuntime();
    assert.strictEqual(allBad.status, 'rotated_gap', '已有轮转缺口时全坏行仍显示轮转缺口');
    assert.ok(allBad.parseFailures >= 1);
    cursor = await readCursor();
    assert.ok(Number(cursor.cursor_payload.lastParseFailures) >= 1, '必须记录无法解析行数');
    assert.strictEqual(cursor.cursor_payload.status, 'rotated_gap');
    step('全坏行记录解析失败并保留缺口');

    // 8. 恢复正常读取后仍保留轮转缺口（不可追回的旧文件尾部），但本次行已解析
    fs.appendFileSync(logPath, line(ts(4, 0)) + '\n');
    const okAfterRotate = await collector.collectNginxRuntime();
    assert.strictEqual(okAfterRotate.status, 'rotated_gap');
    assert.strictEqual(okAfterRotate.processed, 1);
    step('轮转后新行仍可读且保留缺口标记');

    // 9. 部分坏行：干净文件 + 部分坏行 → partial 缺口；空轮询不能覆盖；下次干净读取恢复 ok
    fs.rmSync(logPath, { force: true });
    fs.rmSync(logPath + '.1', { force: true });
    await pool.query("DELETE FROM ops.sync_cursors WHERE scope_key='site_analytics:nginx'");
    await pool.query("DELETE FROM ops.site_runtime_minute WHERE layer='nginx'");
    fs.writeFileSync(logPath, line(ts(10, 0)) + '\n');
    const fresh = await collector.collectNginxRuntime();
    assert.strictEqual(fresh.status, 'initialized_at_tail', '新文件无游标时重新从尾部开始');
    fs.appendFileSync(logPath, line(ts(11, 0)) + '\n' + 'broken line here\n');
    const partial = await collector.collectNginxRuntime();
    assert.strictEqual(partial.status, 'partial');
    cursor = await readCursor();
    assert.strictEqual(cursor.cursor_payload.status, 'partial');
    assert.strictEqual(cursor.cursor_payload.gapKind, 'partial');
    rows = await readRows();
    assert.ok(rows.some(r => r.coverage_status === 'partial'), '部分坏行必须把同批分钟行标为不完整');
    const emptyAfterPartial = await collector.collectNginxRuntime();
    assert.strictEqual(emptyAfterPartial.status, 'partial', '空轮询不得把部分解析缺口覆盖成 ok');
    cursor = await readCursor();
    assert.strictEqual(cursor.cursor_payload.status, 'partial');
    fs.appendFileSync(logPath, line(ts(12, 0)) + '\n');
    const recoveredPartial = await collector.collectNginxRuntime();
    assert.strictEqual(recoveredPartial.status, 'ok', '后续干净读取后从部分解析缺口恢复');
    cursor = await readCursor();
    assert.strictEqual(cursor.cursor_payload.status, 'ok');
    assert.strictEqual(cursor.cursor_payload.gapKind, undefined, '恢复后清掉部分解析缺口字段');
    step('部分坏行→空轮询→恢复，状态与分钟行均正确');

    // 10. 运行汇总不把事件循环行混入请求统计（真实 SQL）
    const bucket = '2026-06-01T00:00:00.000Z';
    await pool.query(`INSERT INTO ops.site_runtime_minute(layer,bucket_start,batch_id,route_key,request_kind,request_count,duration_buckets,sample_type,coverage_status)
      VALUES ('app',$1,'gap-test-req','/api/demo','api',1,'{"lt100":1}'::jsonb,'request','partial')`, [bucket]);
    await pool.query(`INSERT INTO ops.site_runtime_minute(layer,bucket_start,batch_id,route_key,request_kind,request_count,duration_buckets,sample_type,coverage_status)
      VALUES ('app',$1,'gap-test-loop','__event_loop__','unknown',0,'{}'::jsonb,'event_loop','sampled')`, [bucket]);
    await pool.query(`INSERT INTO ops.site_runtime_minute(layer,bucket_start,batch_id,route_key,request_kind,request_count,duration_buckets,sample_type,coverage_status)
      VALUES ('nginx',$1,'gap-test-nginx','__static__','static',1,'{"lt100":1}'::jsonb,'access_log','complete')`, [bucket]);
    const summary = await repository.select_ops_site_runtime_minute_1([new Date('2026-06-01T00:00:00.000Z'), new Date('2026-06-02T00:00:00.000Z')]);
    const appRow = summary.rows.find(r => r.layer === 'app');
    const nginxRow = summary.rows.find(r => r.layer === 'nginx');
    assert.ok(appRow, '汇总必须返回 app 层');
    assert.strictEqual(Number(appRow.sample_rows), 1, 'app 层样本行数只统计请求样本，不含事件循环行');
    assert.strictEqual(Number(appRow.partial_rows), 1, '缺失行数只来自请求样本');
    assert.strictEqual(Number(nginxRow.sample_rows), 1, '网关层 access_log 样本必须计入');
    step('运行汇总样本数与缺失率不计入事件循环行');

    // 11. 健康页渲染：轮转/部分解析/不可读状态必须原样可见
    const { bootFrontendEnv } = require('./helpers/regression-harness');
    const env = bootFrontendEnv({ html: '<!DOCTYPE html><html><body></body></html>', scripts: ['shared/analytics-catalog.js', 'js/admin-analytics.js'] });
    try {
      const html = env.window.analyticsHealthHtml({
        range: '30d', coverage: { status: 'complete' }, config: { enabled: true, secretConfigured: true, retentionDays: 30, nginxConfigured: true },
        events: {}, runtime: {}, dependency: {}, budgets: [], circuits: [], datasets: [], quality: [], jobs: [], alerts: [],
        nginxCursor: { last_error: '日志文件已轮转，旧文件尾部未核对', cursor_payload: { status: 'rotated_gap', generation: 1, offset: 1024, gapKind: 'rotated', gapAt: ts(5, 0), lastParseFailures: 2 } },
      });
      assert.ok(html.includes('旧文件尾部未核对'), '健康页必须展示轮转缺口');
      assert.ok(html.includes('上次无法解析 2 行'), '健康页必须展示无法解析行数');
    } finally { env.close(); }
    step('健康页展示缺口状态');

    // 12. 汇总覆盖状态必须反映部分采样缺失（F-04）
    const rt = await require('../services/siteAnalytics').getRuntime({ range: '7d' });
    const nginxSummary = (rt.summary || []).find(x => x.layer === 'nginx');
    assert.ok(nginxSummary && Number(nginxSummary.partial_rows) > 0, '测试数据应包含部分覆盖的网关采样行');
    assert.strictEqual(rt.coverage.status, 'partial', '存在部分采样行时整体覆盖状态必须为 partial');

    await pool.end().catch(() => {});
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    try { await admin.query(`DROP DATABASE IF EXISTS ${tmpDb} WITH (FORCE)`); } catch (_) {}
    await admin.end().catch(() => {});
  }
  console.log('nginx-collector-gaps: ' + passed + ' 项通过');
})().catch(error => {
  console.error('nginx-collector-gaps FAILED:', error && error.stack || error);
  process.exit(1);
});

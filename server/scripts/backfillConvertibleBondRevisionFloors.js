// 一次性补齐历史下修公告缺失的「下修底价」（线上反馈 #292）。
// 只读官方公告 PDF 重跑现有转股价变动解析器，把公告已明示的底价写回：
//   - event.convertible_bond_revision_events.revision_floor_price / reached_floor / details.price_change
//   - analytics.convertible_bond_announcement_history.raw_payload.revision_floor_price
// 默认只预览不写库；--apply 才落库。已有底价不覆盖，解析不到不动。
'use strict';

const { pool } = require('../db/connection');
const { extractPriceChangeDetails } = require('../services/convertibleBondAnalysisStore');

const APPLY = process.argv.includes('--apply');
const LIMIT_ARG = process.argv.find(arg => arg.startsWith('--limit='));
const LIMIT = LIMIT_ARG ? Math.max(1, Number(LIMIT_ARG.split('=')[1]) || 1) : null;
const BATCH_SIZE = 10;

function finite(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function sourceOf(url) {
  const text = String(url || '');
  if (text.includes('szse.cn')) return 'szse';
  if (text.includes('sse.com.cn')) return 'sse';
  if (text.includes('hkexnews')) return 'hkex';
  return 'cninfo';
}

async function loadTargets() {
  const { rows } = await pool.query(`
    SELECT url, MAX(title) AS title FROM (
      SELECT source_url AS url, title
        FROM event.convertible_bond_revision_events
       WHERE event_type = 'implemented'
         AND revision_floor_price IS NULL
         AND COALESCE(source_url, '') <> ''
         AND price_after IS NOT NULL
      UNION ALL
      SELECT source_url AS url, summary AS title
        FROM analytics.convertible_bond_announcement_history
       WHERE fact_type = 'price_change'
         AND COALESCE(source_url, '') <> ''
         AND COALESCE((raw_payload->>'revision_floor_price')::numeric, 0) <= 0
         AND summary ~ '向下修正|下修'
         AND price_after IS NOT NULL
    ) t
    GROUP BY url
    ORDER BY url
    ${LIMIT ? 'LIMIT ' + Number(LIMIT) : ''}`);
  return rows;
}

function floorReached(priceAfter, floor) {
  const after = finite(priceAfter);
  const floorValue = finite(floor);
  if (after === null || floorValue === null || floorValue <= 0) return null;
  const floorTick = Math.ceil((floorValue - 0.00000001) * 100) / 100;
  return Math.abs(after - floorTick) <= 0.005;
}

async function applyExtracted(item) {
  const floor = finite(item.revision_floor_price);
  const after = finite(item.price_after);
  if (floor === null || floor <= 0) return { floorUpdated: 0, historyUpdated: 0 };
  // 规则上修正后的转股价不得低于下修底价；底价高于新转股价说明解析串到了别的条款，宁可不写也不误判。
  if (after !== null && floor > after + 0.0001) return { floorUpdated: 0, historyUpdated: 0, discarded: true };
  const priceChange = {
    price_before: finite(item.price_before),
    price_after: finite(item.price_after),
    change_date: item.change_date || null,
    meeting_date: item.meeting_date || null,
    proposal_date: item.proposal_date || null,
    revision_floor_price: floor,
    parser_version: item.parser_version || null,
  };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const events = await client.query(
      `UPDATE event.convertible_bond_revision_events
          SET revision_floor_price = $2,
              reached_floor = CASE WHEN price_after IS NOT NULL THEN $3 ELSE reached_floor END,
              details = COALESCE(details, '{}'::jsonb) || jsonb_build_object('price_change', COALESCE(details->'price_change', '{}'::jsonb) || $4::jsonb),
              updated_at = now()
        WHERE source_url = $1 AND event_type = 'implemented' AND revision_floor_price IS NULL`,
      [item.source_url, floor, floorReached(item.price_after, floor), JSON.stringify(priceChange)]
    );
    // analytics.convertible_bond_announcement_history 是跨表 UNION 视图，不可直接 UPDATE；
    // price_change 事实的底座是 fundamental.convertible_bond_price_changes，
    // 其来源链接放在 raw_payload.url / raw_payload.source_url。
    const history = await client.query(
      `UPDATE fundamental.convertible_bond_price_changes
          SET raw_payload = COALESCE(raw_payload, '{}'::jsonb)
                || jsonb_build_object('revision_floor_price', $2::numeric)
                || CASE WHEN $3::text IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('proposal_date', $3::text) END
                || CASE WHEN $4::text IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('meeting_date', $4::text) END
        WHERE COALESCE(raw_payload->>'url', raw_payload->>'source_url', '') = $1
          AND COALESCE((raw_payload->>'revision_floor_price')::numeric, 0) <= 0`,
      [item.source_url, floor, item.proposal_date || null, item.meeting_date || null]
    );
    await client.query('COMMIT');
    return { floorUpdated: events.rowCount || 0, historyUpdated: history.rowCount || 0 };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function main() {
  const targets = await loadTargets();
  console.log(`[下修底价回填] 待处理公告 ${targets.length} 份，模式=${APPLY ? 'apply' : 'dry-run'}`);
  let extractedCount = 0, failedBatches = 0, eventsUpdated = 0, historyUpdated = 0, unresolved = 0;
  for (let i = 0; i < targets.length; i += BATCH_SIZE) {
    const chunk = targets.slice(i, i + BATCH_SIZE);
    const events = chunk.map(row => ({
      source: sourceOf(row.url),
      source_number: row.url,
      url: row.url,
      title: row.title || '关于向下修正转股价格的公告',
      event_date: null,
      category: '转股价格',
      is_official: true,
      raw: {},
    }));
    let extracted = [];
    try {
      extracted = await extractPriceChangeDetails(events, []);
    } catch (error) {
      failedBatches++;
      console.error(`[下修底价回填] 批次 ${i / BATCH_SIZE + 1} 解析失败：${String(error.message || error).slice(0, 200)}`);
      continue;
    }
    const byUrl = new Map((extracted || []).map(item => [item.source_url, item]));
    for (const row of chunk) {
      const item = byUrl.get(row.url);
      const floor = item ? finite(item.revision_floor_price) : null;
      const after = item ? finite(item.price_after) : null;
      if (!item || floor === null || floor <= 0 || (after !== null && floor > after + 0.0001)) {
        unresolved++;
        if (item && floor !== null && after !== null && floor > after + 0.0001) {
          console.log(`  跳过可疑底价 ${floor} > 现价 ${after} | ${row.url}`);
        }
        continue;
      }
      extractedCount++;
      console.log(`  底价 ${floor} | 现价 ${item.price_after} | 到底=${floorReached(item.price_after, floor)} | ${row.url}`);
      if (APPLY) {
        const result = await applyExtracted(item);
        eventsUpdated += result.floorUpdated;
        historyUpdated += result.historyUpdated;
      }
    }
  }
  console.log(`[下修底价回填] 完成：解析到底价 ${extractedCount} 份，未取得底价 ${unresolved} 份，失败批次 ${failedBatches}；写入事件 ${eventsUpdated} 行、公告缓存 ${historyUpdated} 行`);
  await pool.end();
}

main().catch(async error => {
  console.error('[下修底价回填] 执行失败：', error);
  try { await pool.end(); } catch (_) {}
  process.exit(1);
});

const { pool } = require('../db/connection');
const { withTransaction } = require('../db/transaction');
const { bumpRevisionsBatch } = require('./datasetRevisionRepository');
const { DATASET_REVISION_KEYS } = require('../domain/datasetRevisionKeys');

const SOURCE = 'tencent';

async function loadCache(symbols, sources = [SOURCE]) {
  if (!symbols.length) return new Map();
  try {
    const { rows } = await pool.query(
      `SELECT DISTINCT ON (symbol) symbol, source, code, market, name, price, change_pct, quote_time, fetched_at
         FROM market_quote_cache WHERE source = ANY($1::text[]) AND symbol = ANY($2::text[])
          AND ((source = 'tencent' AND symbol !~ '^hk[0-9]{5}$') OR
               ((symbol ~ '^hk[0-9]{5}$' OR symbol IN ('hkHSI','hkHSCEI','hkHSTECH') OR symbol ~ '^(sh|sz|bj)[0-9]{6}$')
                AND market = left(symbol, 2) AND symbol = left(symbol, 2) || code
                AND price > 0 AND quote_time <= now()))
        ORDER BY symbol, quote_time DESC NULLS LAST, fetched_at DESC, source`,
      [sources, symbols]
    );
    return new Map(rows.map(row => [row.symbol, {
      symbol: row.symbol,
      code: row.code,
      market: row.market,
      name: row.name,
      price: row.price == null ? null : Number(row.price),
      change: row.change_pct == null ? null : Number(row.change_pct),
      quote_time: row.quote_time,
      fetched_at: row.fetched_at,
      source: row.source,
      cached: true,
    }]));
  } catch (_) {
    // 兼容迁移尚未执行或数据库临时不可用；行情仍可直连上游。
    return new Map();
  }
}

async function saveCache(quotes) {
  const rows = Array.from(quotes.values());
  if (!rows.length) return;
  const chunkSize = 100;
  try {
    await withTransaction(async (runner) => {
      for (let start = 0; start < rows.length; start += chunkSize) {
        const chunk = rows.slice(start, start + chunkSize);
        const values = [];
        const params = [];
        chunk.forEach((row, index) => {
          const base = index * 8;
          values.push(`($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8})`);
          params.push(row.symbol, row.source || SOURCE, row.code, row.market, row.name || '', row.price, row.change, row.quote_time);
        });
        await runner.query(
          `INSERT INTO market_quote_cache
             (symbol, source, code, market, name, price, change_pct, quote_time)
           VALUES ${values.join(',')}
           ON CONFLICT (symbol, source) DO UPDATE SET
             code=EXCLUDED.code, market=EXCLUDED.market,
             name=COALESCE(NULLIF(EXCLUDED.name, ''), market_quote_cache.name),
             price=EXCLUDED.price, change_pct=EXCLUDED.change_pct,
             quote_time=EXCLUDED.quote_time, fetched_at=now()
           WHERE market_quote_cache.quote_time IS NULL
              OR EXCLUDED.quote_time >= market_quote_cache.quote_time`,
          params
        );
      }
      await bumpRevisionsBatch([
        { datasetKey: DATASET_REVISION_KEYS.BOND_LIST_QUOTES },
        { datasetKey: DATASET_REVISION_KEYS.COMMON_INDICES_QUOTES },
      ], runner);
    });
  } catch (_) {
    // 缓存写入失败不能让行情请求失败；同事务回滚确保不留半状态。
  }
}

module.exports = { loadCache, saveCache };

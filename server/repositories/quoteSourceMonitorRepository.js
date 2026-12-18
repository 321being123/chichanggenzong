// 行情来源监控只读仓储（方案 P2）：只读已有运行证据（实时行情缓存与外部接口熔断状态），
// 不触发外采、不写任何表、不返回凭据指纹或个人账户明细。
'use strict';

const { pool } = require('../db/connection');

// 实时行情三源；tushare_daily 等日线缓存不属于实时报价来源，不计入监控。
const REALTIME_QUOTE_SOURCES = ['tencent', 'xueqiu', 'sina'];

async function listRealtimeQuoteCacheRows(client = pool) {
  const { rows } = await client.query(
    `SELECT source, symbol, code, market, price::float8 AS price, quote_time, fetched_at
       FROM market_quote_cache
      WHERE source = ANY($1::text[])
      ORDER BY source, market, symbol`,
    [REALTIME_QUOTE_SOURCES],
  );
  return rows;
}

async function listOpenExternalCircuits(client = pool) {
  const { rows } = await client.query(
    `SELECT source, api_name, state, error_code, error_type, detail, opened_at, recover_at, last_success_at, updated_at
       FROM ops.external_circuits
      WHERE state = 'open'
      ORDER BY updated_at DESC
      LIMIT 50`,
  );
  return rows;
}

module.exports = {
  REALTIME_QUOTE_SOURCES,
  listRealtimeQuoteCacheRows,
  listOpenExternalCircuits,
};

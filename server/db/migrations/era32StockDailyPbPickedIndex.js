'use strict';

// ========== 迁移 264：选股 PB 历史分位部分覆盖索引（#319，2026-12-28） ==========
// 背景：2026-12-28 已在生产库并发创建同名索引（481 MB，72 只 A 股 5 年窗查询
// 1542.8ms → 78.8ms / 19.6x，JIT 消除）。此处补登记幂等迁移以保持仓库与生产一致：
// - 谓词 `WHERE pb IS NOT NULL` 与 server/repositories/stockSelectionRepository.js 查询一致；
// - 生产库索引已存在时 `IF NOT EXISTS` 为零耗时无锁空操作；新空库可自动补齐。

async function migration264StockDailyPbPickedCoveringIndex(dbPool) {
  await dbPool.query(`
    CREATE INDEX IF NOT EXISTS ix_stock_daily_pb_picked_inst_mkt_date_pb
      ON analytics.stock_daily_pb_picked (instrument_id, market, trade_date)
      INCLUDE (pb)
      WHERE pb IS NOT NULL;
  `);
}

module.exports = {
  migration264StockDailyPbPickedCoveringIndex,
};

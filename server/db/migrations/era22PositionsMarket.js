'use strict';

/**
 * 迁移 245（反馈 #193）：
 * 1. 为 public.positions 与 public.trades 增加正式列 market TEXT DEFAULT ''；
 * 2. 将原混在 subtype 中的市场值（沪市/深市/京市/港股/美股/A股）拆分到 market 列，并将对应股票细类统一为 '股票'；
 * 3. 将原重复细类 '基金/ETF' 统一迁移为 'ETF'，并按代码前缀为 ETF/LOF/可转债/信用债/债券基金补齐 market。
 * 全程幂等，可安全重复执行。
 */
async function backfillTableMarketAndSubtype(pool, tableName) {
  // 1) 原 subtype 为市场名：拆出 market，细类置为 '股票'
  await pool.query(`
    UPDATE public.${tableName}
    SET market = subtype,
        subtype = '股票'
    WHERE subtype IN ('沪市', '深市', '京市', '港股', '美股')
  `);

  // 2) 兼容更早期遗留的 subtype = 'A股'
  await pool.query(`
    UPDATE public.${tableName}
    SET market = CASE
          WHEN UPPER(TRIM(COALESCE(code, ''))) ~ '^(SH)?(6|5|11|01|204)' THEN '沪市'
          WHEN UPPER(TRIM(COALESCE(code, ''))) ~ '^(BJ)?(8|4|92)' THEN '京市'
          ELSE '深市'
        END,
        subtype = '股票'
    WHERE subtype = 'A股'
  `);

  // 3) 删除重复细类 '基金/ETF'，自动归并至 'ETF'
  await pool.query(`
    UPDATE public.${tableName}
    SET subtype = 'ETF'
    WHERE subtype = '基金/ETF'
  `);

  // 4) 为已有非股票细类（可转债/信用债/ETF/LOF/债券基金/股票）补齐缺失的 market
  await pool.query(`
    UPDATE public.${tableName}
    SET market = CASE
          WHEN UPPER(TRIM(COALESCE(code, ''))) ~ '\\.HK$' OR UPPER(TRIM(COALESCE(code, ''))) ~ '^(HK|H)?[0-9]{5}$' THEN '港股'
          WHEN UPPER(TRIM(COALESCE(code, ''))) ~ '^[A-Z]{1,6}(\\.[A-Z])?$' THEN '美股'
          WHEN UPPER(TRIM(COALESCE(code, ''))) ~ '^(SH)?(6|5|11|01|204)' OR UPPER(TRIM(COALESCE(code, ''))) ~ '\\.SH$' THEN '沪市'
          WHEN UPPER(TRIM(COALESCE(code, ''))) ~ '^(BJ)?(8|4|92)' OR UPPER(TRIM(COALESCE(code, ''))) ~ '\\.BJ$' THEN '京市'
          WHEN UPPER(TRIM(COALESCE(code, ''))) ~ '^(SZ)?(0|3|12|15|16|18|131)' OR UPPER(TRIM(COALESCE(code, ''))) ~ '\\.SZ$' THEN '深市'
          ELSE ''
        END
    WHERE COALESCE(market, '') = ''
      AND subtype NOT IN ('现金', '场外基金')
      AND TRIM(COALESCE(code, '')) <> ''
  `);
}

async function migration245PositionsMarketAndEtfSubtype(pool) {
  await pool.query(`ALTER TABLE public.positions ADD COLUMN IF NOT EXISTS market TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE public.trades ADD COLUMN IF NOT EXISTS market TEXT DEFAULT ''`);
  await backfillTableMarketAndSubtype(pool, 'positions');
  await backfillTableMarketAndSubtype(pool, 'trades');
}

module.exports = {
  migration245PositionsMarketAndEtfSubtype,
};

'use strict';

const { pool } = require('../db/connection');

function listMarketCalendar(executor, ...args) { return executor(`SELECT trade_date::text AS trade_date, is_open, source_code, raw_payload
       FROM market.trade_calendar
      WHERE exchange='HKEX' AND trade_date=ANY($1::date[])`, ...args); }

function readHkCalendarWatermark(startDate, endDate, executor = pool) {
  const queryFn = typeof executor === 'function' ? executor : (sql, params) => executor.query(sql, params);
  return queryFn(
    `SELECT COUNT(*)::int AS cnt,
            MAX(ingested_at)::text AS latest_ingested,
            COUNT(*) FILTER (WHERE is_open IS TRUE)::int AS open_cnt,
            COUNT(*) FILTER (WHERE raw_payload->'official_schedule'->>'session_type' = 'half_day')::int AS half_cnt
       FROM market.trade_calendar
      WHERE exchange='HKEX' AND trade_date BETWEEN $1::date AND $2::date`,
    [startDate, endDate]
  );
}

module.exports = { listMarketCalendar, readHkCalendarWatermark };

'use strict';

// 任务上下文透传合同（专项方案 FIX-07 ~ FIX-10）。
const { z } = require('zod');

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const positiveInt = z.int().positive();
const codeText = z.string().min(1).max(32);
const codeList = z.array(codeText).max(2000);
const currencyCode = z.string().min(1).max(8);
const scalarText = z.string().min(1).max(128);

const PASSTHROUGH_FIELDS = new Map([
  // FIX-07：指定目标日的公司财务补数被槽位业务日顶替。
  ['company_financial_incremental_sync:stock_analysis', {
    targetDate: isoDate,
  }],
  // FIX-08：回测入队的起止区间与币种被截断，只能按默认区间跑。
  ['stock_analysis_refresh:selection_backtest', {
    startDate: isoDate,
    endDate: isoDate,
    currency: currencyCode,
  }],
  // FIX-09：定向转债公告补数丢失代码与批次上限，退化为无界全量扫描。
  ['convertible_bond_announcement_history_sync:*', {
    tsCodes: codeList,
    bondCodes: codeList,
    fromDate: isoDate,
    toDate: isoDate,
    limit: positiveInt,
  }],
  // FIX-10：批量重跑与窗口刷新的配额/窗口被截断。
  ['convertible_bond_announcement_reparse:*', { limit: positiveInt }],
  ['convertible_bond_revision_motive_inputs_sync:*', { limit: positiveInt }],
  ['account_price_backfill:*', { limit: positiveInt }],
  ['convertible_bond_universe_refresh:*', { windowDays: positiveInt }],
  ['convertible_bond_analysis_inputs_sync:*', { bondCodes: codeList, tsCodes: codeList, limit: positiveInt }],
  ['hk_ipo_postclose:*', { market: scalarText }],
  ['classroom_window_backfill:*', {
    startYear: z.int().min(1990).max(2030),
    totalRounds: z.literal(15),
    perIndustryTarget: z.int().min(3).max(10),
    industries: z.array(z.object({ codes: codeList.optional() })).max(2000),
    targetCodes: codeList,
    targetIndustryCodes: codeList,
    limitCodes: positiveInt,
    candidatePoolOnly: z.boolean(),
  }],
]);

function fieldSpecsFor(jobCode, mode) {
  const code = String(jobCode || '');
  const normalizedMode = String(mode || 'core');
  return PASSTHROUGH_FIELDS.get(`${code}:${normalizedMode}`)
    || PASSTHROUGH_FIELDS.get(`${code}:*`)
    || null;
}

/**
 * 按声明表把 request_payload 里的定向参数补进已构造的上下文。
 * 返回新的上下文对象与丢弃证据，不修改入参。
 */
function applyContextPassthrough(runContext, claimed) {
  const payload = (claimed && claimed.request_payload) || {};
  const mode = (runContext && runContext.mode) || payload.mode || 'core';
  const specs = fieldSpecsFor(claimed && claimed.job_code, mode);
  if (!specs) return { context: runContext, dropped: [] };
  const context = { ...runContext };
  const dropped = [];
  for (const [field, schema] of Object.entries(specs)) {
    if (!Object.prototype.hasOwnProperty.call(payload, field)) continue;
    const raw = payload[field];
    if (raw === null || raw === undefined || raw === '') continue;
    const parsed = schema.safeParse(raw);
    if (parsed.success) context[field] = parsed.data;
    else dropped.push({ field, reason: (parsed.error.issues[0] && parsed.error.issues[0].code) || 'invalid' });
  }
  return { context, dropped };
}

module.exports = { PASSTHROUGH_FIELDS, fieldSpecsFor, applyContextPassthrough };

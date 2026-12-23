// ========== 打新日历路由（读取 Python 定时任务写入 PostgreSQL 的打新数据） ==========
const express = require('express');
const asyncHandler = require('../middleware/async');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const ipoRepository = require('../repositories/ipoRepository');
const { requireLogin } = require('../middleware/auth');
const { getBondBySecurityCode, getBondHistoryList } = require('../services/bondDataService');
const { getHkFormalGateStatus } = require('../services/hkIpoBacktest');
const { normalizeHkIpoShortName } = require('../services/hkIpoMarketSignals');
const { attachFirstDayPerformance } = require('../services/ipoIntraday');
const { getJobDefinition } = require('../services/jobDefinitions');

router.use((req, res, next) => {
  if (!getJobDefinition('hk_ipo_preopen').disabled) return next();
  const hkRequest = (req.path === '/calendar' && String(req.query.market).toUpperCase() === 'HK')
    || (req.path === '/history' && req.query.type === 'hk_stock')
    || (req.path === '/report/code' && /^\d{1,5}(?:\.HK)?$/i.test(String(req.query.code || '')));
  if (hkRequest) return res.status(503).json({ code: 'HK_IPO_SUSPENDED', error: '港股 IPO 功能暂时下线，等待可用数据源后恢复。' });
  if (req.path === '/calendar' && String(req.query.market).toUpperCase() === 'ALL') req.query.market = 'CN';
  next();
});

function isBeijingStock(code) {
  return /^(920|82|83|87|43)/.test(String(code || ''));
}

function filterBeijingStocks(calendar) {
  return (calendar || []).map(day => ({
    ...day,
    apply_stocks: (day.apply_stocks || []).filter(item => !isBeijingStock(item.code)),
    list_stocks: (day.list_stocks || []).filter(item => !isBeijingStock(item.code)),
  }));
}

function resolveHkIpoDisplayName(row = {}) {
  const hkipoxShortName = normalizeHkIpoShortName(row.hkipox_short_name);
  if (hkipoxShortName) return hkipoxShortName;
  const names = [row.security_name_cn, row.quote_name, row.instrument_name, row.security_name, row.name]
    .map(value => String(value || '').trim()).filter(Boolean);
  return names.find(name => /[\u3400-\u9fff]/.test(name)) || names[0] || '';
}

function extractCodeReport(md, code) {
  const lines = String(md || '').split(/\r?\n/);
  const heading = new RegExp(`^####\\s+.+?[（(]${code}[）)]`);
  const start = lines.findIndex(line => heading.test(line));
  if (start < 0) return '';
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^#{2,4}\s+/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n').trim();
}

function extractReportFooter(md) {
  const text = String(md || '');
  let start = text.indexOf('## 📊 预测跟踪统计');
  if (start < 0) start = text.indexOf('## 📊 当前赛道热度系数');
  if (start < 0) return '';
  const footer = text.indexOf('*本报告由打新日报系统自动生成', start);
  return text.slice(start, footer >= 0 ? footer : text.length).trim();
}

function codeReportWithFooter(md, code) {
  const section = extractCodeReport(md, code);
  if (!section) return String(md || '');
  return [section, extractReportFooter(md)].filter(Boolean).join('\n\n---\n\n');
}

function valueOrDash(value, suffix = '') {
  return value === null || value === undefined || value === '' ? '暂无' : `${value}${suffix}`;
}

const IPO_MODEL_FEATURE_META = {
  issue_price: { label: '发行价', unit: '元/股' },
  issue_pe: { label: '发行PE', unit: '倍' },
  industry_pe: { label: '行业PE', unit: '倍' },
  fund_raised: { label: '募资规模', unit: '亿元' },
  online_shares: { label: '网上发行量', unit: '万股' },
  total_shares: { label: '发行总量', unit: '万股' },
  online_lottery_rate: { label: '网上中签率', unit: '%' },
  oversubscribe_multiple: { label: '超额认购倍数', unit: '倍' },
  circulation_mv: { label: '流通市值', unit: '亿元' },
  subscribe_upper_limit: { label: '申购上限', unit: '万股' },
  pe_ratio: { label: 'PE比值', unit: '无单位：发行PE÷行业PE' },
  circulation_mv_log: { label: '流通市值对数', unit: '无单位：log1p(流通市值)' },
  fund_raised_log: { label: '募资规模对数', unit: '无单位：log1p(募资规模)' },
  price_times_pe: { label: '发行价×PE', unit: '无单位：发行价×发行PE÷100' },
  lottery_rate_inverse: { label: '中签率倒数', unit: '无单位：1÷(中签率+0.001)' },
  circulation_per_lot: { label: '流通市值/中签率', unit: '无单位：流通市值÷(中签率+0.001)' },
  issue_pe_squared: { label: '发行PE平方', unit: '无单位：发行PE²÷1000' },
};

function cnStockSector(row) {
  const exposure = row && row.business_exposure && typeof row.business_exposure === 'object'
    ? row.business_exposure : {};
  const items = Array.isArray(exposure.exposures) ? exposure.exposures : [];
  const top = items.find(item => item && item.label);
  if (top) return `${top.label}${exposure.confidence != null ? `（可信度${Number(exposure.confidence).toFixed(2)}）` : ''}`;
  return row && row.industry ? `${row.industry}（行业兜底）` : '待补全';
}

function cnStockIndustryChain(exposure) {
  const chain = exposure && typeof exposure.industry_chain === 'object' ? exposure.industry_chain : {};
  const clean = value => String(value == null ? '' : value).trim();
  const uniq = values => [...new Set(values.map(clean).filter(Boolean))];
  const products = uniq(Array.isArray(chain.products) ? chain.products : []);

  // 同一句招股书原文常被切成多个上游条目；按行业全局去重，产品名只在「本环节」列一次。
  const upstreamGroups = new Map();
  for (const item of Array.isArray(chain.upstream) ? chain.upstream : []) {
    const industry = clean(item && item.industry);
    const product = clean(item && item.product) || '公司产品';
    if (!industry) continue;
    if (!upstreamGroups.has(product)) upstreamGroups.set(product, []);
    upstreamGroups.get(product).push(industry);
  }
  const seenIndustry = new Set();
  const upstream = [];
  for (const [product, industries] of upstreamGroups) {
    const unique = uniq(industries).filter(function (industry) {
      if (seenIndustry.has(industry)) return false;
      seenIndustry.add(industry);
      return true;
    });
    if (unique.length) upstream.push(`${unique.join('、')}→${product}`);
  }

  // 下游每条都挂着同一份全量产品名，逐条拼「产品→应用」会把产品名重复十几次；
  // 改为只列去重后的应用名，产品仍由「本环节」统一说明。
  const downstreamItems = Array.isArray(chain.downstream) ? chain.downstream : [];
  const downstream = uniq(downstreamItems.map(item => item && item.industry));
  const relatedTracks = uniq(downstreamItems.flatMap(item =>
    Array.isArray(item && item.related_tracks) ? item.related_tracks : []
  ));
  if (!upstream.length && !downstream.length) return null;
  const direct = (Array.isArray(exposure.exposures) ? exposure.exposures : [])
    .find(item => item && item.relationship === 'direct_business');
  return {
    summary: `上游关系：${upstream.join('；') || '未披露'}；本环节：${products.join('、') || direct && direct.label || '主营产品'}；下游关系：${downstream.join('；') || '未披露'}`,
    relatedTracks,
    evidence: chain.evidence && typeof chain.evidence === 'object' ? chain.evidence : {},
  };
}

async function buildCnStockLiveReport(code) {
  const result = await ipoRepository.searchIpoHistory({ code });
  const row = result.rows[0];
  if (!row) return '';
  const context = row.prediction_context && typeof row.prediction_context === 'object'
    ? row.prediction_context : {};
  let quality = row.data_quality_status && typeof row.data_quality_status === 'object'
    ? row.data_quality_status : {};
  if (typeof row.data_quality_status === 'string') {
    try { quality = JSON.parse(row.data_quality_status); } catch (_) { quality = {}; }
  }
  const pending = Array.isArray(quality.pending_not_due) ? quality.pending_not_due : [];
  const missing = Array.isArray(quality.missing_fields) ? quality.missing_fields : [];
  const fieldStates = quality.field_states && typeof quality.field_states === 'object' ? quality.field_states : {};
  const pendingLabels = {
    industry_pe: '行业市盈率',
    listing_date: '上市日期',
    online_lottery_rate: '网上中签率',
    oversubscribe_multiple: '最终超额认购倍数',
  };
  const sectorLabel = context.sector_label || '';
  const sectorComponents = Array.isArray(context.sector_components) ? context.sector_components : [];
  const topSector = sectorComponents.find(item => item && (item.label || item.sector_key)) || {};
  const sectorHeatMultiplier = topSector.multiplier == null ? null : Number(topSector.multiplier);
  const sectorSampleCount = topSector.sample_count == null ? null : Number(topSector.sample_count);
  const appliedSectorMultiplier = context.sector_multiplier ?? row.sector_multiplier;
  const sectorConfidence = context.sector_confidence ?? row.sector_confidence;
  const calculation = context.calculation_detail && typeof context.calculation_detail === 'object'
    ? context.calculation_detail : {};
  const adviceCalculation = context.advice_calculation && typeof context.advice_calculation === 'object'
    ? context.advice_calculation : {};
  const missingLabels = {
    industry: '所属行业',
    industry_pe: '行业市盈率',
    main_business: '主营业务',
    business_exposure: '业务赛道',
  };
  function missingReason(field) {
    const state = fieldStates[field] && typeof fieldStates[field] === 'object' ? fieldStates[field] : {};
    if (field === 'industry_pe' && state.status === 'not_required') return '北交所行业市盈率仅记录，不作为告警来源';
    if (field === 'industry_pe' && state.status === 'not_disclosed') return `官方尚未披露，${state.disclosure_due || '后续公告发布时'}复查，不作为当前告警来源`;
    if (state.status === 'document_not_found') {
      return field === 'industry_pe'
        ? '发行公告候选尚未找到，行业样本也暂未匹配'
        : '招股说明书/招股意向书候选尚未找到';
    }
    if (state.status === 'document_unavailable') return '已找到候选文档，但当前下载失败，系统会继续重试';
    if (state.status === 'document_parse_failed') return '文档已找到，但解析器尚未识别出该字段';
    if (state.status === 'document_field_absent') return '发行公告已解析，但原文没有披露该字段';
    if (state.status === 'source_unavailable' && state.reason === 'insufficient_or_unmatched_industry_sample') {
      return '当前同行样本不足或行业名称无法匹配，系统低频复查';
    }
    if (state.status === 'source_unavailable') return '上游来源暂不可用，系统会继续重试';
    return '资料尚未补全，系统会继续重试';
  }
  const prediction = row.pred_return == null
    ? '待计算'
    : `${row.pred_return}%${context.prediction_range_low != null && context.prediction_range_high != null
      ? `（可能区间${context.prediction_range_low}%～${context.prediction_range_high}%）` : ''}`;
  const stage = context.prediction_stage_label || '研究估算';
  const lines = [
    `# 📄 打新详情 — ${row.security_name || code}（${code}）`,
    '',
    '## 基本资料',
    `- **市场板块**：${valueOrDash(row.market_type)}`,
    `- **所属行业**：${valueOrDash(row.industry)}`,
    `- **申万二级行业**：${valueOrDash(context.sector_industry_taxonomy && context.sector_industry_taxonomy.l2_name)}`,
    `- **业务赛道**：${cnStockSector(row)}`,
    `- **主营业务**：${valueOrDash(row.main_business)}`,
    `- **发行价格**：${valueOrDash(row.issue_price, '元')}`,
    `- **发行市盈率**：${valueOrDash(row.issue_pe)}`,
    `- **行业市盈率**：${valueOrDash(row.industry_pe)}`,
    `- **募集资金**：${valueOrDash(row.fund_raised, '亿元')}`,
    `- **发行总量**：${valueOrDash(row.total_shares, '万股')}`,
    `- **网上发行量**：${valueOrDash(row.online_shares, '万股')}`,
    `- **网上中签率**：${valueOrDash(row.online_lottery_rate, '%')}`,
    `- **超额认购倍数**：${valueOrDash(row.oversubscribe_multiple, '倍')}`,
    `- **顶格申购上限**：${valueOrDash(row.subscribe_upper_limit, '万股')}`,
    `- **申购日期**：${valueOrDash(row.ipo_date)}`,
    `- **上市日期**：${valueOrDash(row.listing_date)}`,
    '',
    '## 发行阶段预测',
    `- **可能涨幅**：${prediction}`,
    `- **预测版本**：${stage}`,
    `- **预测日期**：${valueOrDash(row.pred_date)}`,
  ];
  const industryChain = cnStockIndustryChain(row.business_exposure);
  if (industryChain) {
    const index = lines.findIndex(line => line.startsWith('- **主营业务**：'));
    lines.splice(index >= 0 ? index + 1 : 5, 0,
      `- **上下游产业链（招股书披露）**：${industryChain.summary}`,
      `- **关联赛道**：${industryChain.relatedTracks.join('、') || '暂无明确赛道映射'}`,
    );
    if (typeof industryChain.evidence.url === 'string' && /^https:\/\//i.test(industryChain.evidence.url)) {
      lines.splice(index >= 0 ? index + 3 : 7, 0,
        `- **产业链证据**：[招股书原文](${industryChain.evidence.url})`);
    }
  }
  if (row.pred_return != null) {
    lines.splice(lines.length - 3, 0,
      '- **预测模型**：XGBoost（发行阶段模型）',
      `- **模型基准涨幅**：${valueOrDash(row.base_pred_return, '%')}`,
      `- **热度赛道**：${valueOrDash(sectorLabel || null)}`,
      `- **赛道热度系数**：${sectorHeatMultiplier != null && Number.isFinite(sectorHeatMultiplier)
        ? `×${sectorHeatMultiplier.toFixed(2)}${sectorSampleCount != null && Number.isFinite(sectorSampleCount) ? `（样本${sectorSampleCount}只）` : ''}`
        : '暂无'}`,
      `- **赛道修正**：${appliedSectorMultiplier != null && Number.isFinite(Number(appliedSectorMultiplier))
        ? `×${Number(appliedSectorMultiplier).toFixed(2)}${sectorConfidence != null ? `（业务可信度${Number(sectorConfidence).toFixed(2)}）` : ''}`
        : '未做赛道修正'}`,
    );
    if (calculation.model) {
      const features = calculation.model_features && typeof calculation.model_features === 'object'
        ? calculation.model_features : {};
      const featureStatus = calculation.model_feature_status && typeof calculation.model_feature_status === 'object'
        ? calculation.model_feature_status : {};
      const featureText = Object.entries(features).map(([key, value]) => {
        const meta = IPO_MODEL_FEATURE_META[key] || { label: key, unit: '无单位：模型字段' };
        const state = featureStatus[key];
        const status = state === '补位' ? '（补位）' : state === '缺失' ? '（缺失）' : '';
        const number = value == null || value === '' ? '暂无' : Number.isFinite(Number(value)) ? Number(value).toFixed(4).replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1') : String(value);
        return `${meta.label}（${meta.unit}）=${number}${status}`;
      });
      const marketContext = calculation.market_context && typeof calculation.market_context === 'object'
        ? calculation.market_context : {};
      const sectorContext = calculation.sector_context && typeof calculation.sector_context === 'object'
        ? calculation.sector_context : {};
      lines.push('', '## 预测计算明细',
        `- **模型**：${calculation.model}（${calculation.model_stage || stage}）`,
        `- **模型输入**：${featureText.length ? featureText.join('；') : '暂无'}`,
        `- **XGBoost原始输出**：${valueOrDash(calculation.raw_model_return, '%')}`,
        `- **模型校准**：板块基准${valueOrDash(calculation.board_base, '%')}，校准系数${valueOrDash(calculation.model_calibration_multiplier, '')}，校准后${valueOrDash(calculation.model_calibrated_return, '%')}`,
        `- **赛道计算**：${calculation.sector_formula || '暂无'}`,
        `- **赛道修正后（个股赛道，非市场信号）**：${valueOrDash(calculation.sector_return, '%')}`,
        `- **市场温度修正（市场整体，非个股赛道热度）**：${valueOrDash(marketContext.level || calculation.market_temperature)}，系数${valueOrDash(marketContext.multiplier ?? calculation.temperature_multiplier, '')}，最终${valueOrDash(calculation.final_return, '%')}`,
        `- **市场温度样本**：${marketContext.status === 'unknown' ? '样本不足，未做温度修正' : `近${marketContext.window_days ?? '—'}天${marketContext.sample_count ?? '—'}只新股${marketContext.break_rate != null ? `，破发率${marketContext.break_rate}%` : ''}`}`,
        `- **最终可能区间**：${calculation.range_low != null && calculation.range_high != null ? `${calculation.range_low}%～${calculation.range_high}%` : '暂无'}`,
        `- **个股赛道分量**：${sectorContext.label ? `${sectorContext.label}，历史系数×${sectorContext.multiplier ?? '—'}` : '无有效赛道分类'}`,
      );
      const components = Array.isArray(context.sector_components) ? context.sector_components : [];
      if (components.length) {
        lines.push('- **赛道成分**：', ...components.map(item => {
          const component = item && typeof item === 'object' ? item : {};
          return `  - ${component.label || component.sector_key || '未知赛道'}：权重${component.weight ?? '暂无'}，历史系数×${component.multiplier ?? '暂无'}，样本${component.sample_count ?? '暂无'}只`;
        }
        ));
      }
    }
    if (Array.isArray(adviceCalculation.steps) && adviceCalculation.steps.length) {
      lines.push('', '## 打新建议评分明细',
        `- **综合评分**：${valueOrDash(adviceCalculation.score, '分')}`,
        `- **市场状态**：${valueOrDash(adviceCalculation.market_temperature)}${adviceCalculation.market_sample_count != null ? `，近${adviceCalculation.market_window_days ?? '—'}天${adviceCalculation.market_sample_count}只新股` : ''}${adviceCalculation.break_rate != null ? `，破发率${adviceCalculation.break_rate}%` : ''}`,
        ...adviceCalculation.steps.map(step => {
          const before = step.before == null ? '起始' : `${step.before}分`;
          const after = step.after == null ? '暂无' : `${step.after}分`;
          const note = step.note ? `（${step.note}）` : '';
          return `- ${step.step || '评分步骤'}：${before} × ${step.multiplier ?? 1} = ${after}${note}`;
        }),
      );
    }
  }
  if (pending.length) {
    lines.push('', '## 尚未公布数据', ...pending.map(field => `- **${pendingLabels[field] || field}**：发行结果公告后更新`));
  }
  const unresolvedDetail = Object.keys(missingLabels).filter(field => {
    const valueMissing = field === 'business_exposure'
      ? !Array.isArray(row.business_exposure?.exposures) || !row.business_exposure.exposures.length
      : row[field] === null || row[field] === undefined || row[field] === '';
    const state = fieldStates[field] && typeof fieldStates[field] === 'object' ? fieldStates[field] : {};
    return valueMissing && (missing.includes(field) || state.status && state.status !== 'value');
  });
  if (unresolvedDetail.length) {
    lines.push('', '## 资料补全状态', ...unresolvedDetail.map(field => `- **${missingLabels[field]}**：${missingReason(field)}`));
  }
  if (fieldStates.industry_pe && fieldStates.industry_pe.status === 'source_unavailable'
      && !unresolvedDetail.includes('industry_pe')) {
    lines.push('', '## 暂无可用来源', '- **行业市盈率**：当前同行样本不足或行业名称无法匹配，系统低频复查，不影响行业、赛道和主营业务完整状态');
  }
  if (row.ld_close_change != null) {
    lines.push('', '## 上市结果', `- **首日收盘涨幅**：${row.ld_close_change}%`);
  }
  lines.push('', `> 资料状态：${quality.status === 'complete' ? '完整' : '部分待补全'}；详情读取已入库事实，不在页面请求时调用外部接口。`);
  return lines.join('\n');
}

function assessHkGreenshoe(details, protectionRatio) {
  const item = details && typeof details === 'object' ? details : {};
  const status = String(item.status || '').toLowerCase();
  const ratio = Number(protectionRatio ?? item.protectionRatioPct);
  if (status === 'exercised' || status === 'over_allocated' || (Number.isFinite(ratio) && ratio > 0)) {
    return '偏利好：有稳价安排';
  }
  if (status === 'not_exercised') return '中性：机制存在，未行使';
  if (status === 'not_available' || status === 'no_over_allocation') return '偏不利：缺少绿鞋保护';
  if (status === 'not_disclosed' || !status) return '待确认';
  return '中性：机制待确认';
}

function calendarDay(date) {
  return { date, weekday: new Intl.DateTimeFormat('zh-CN', { weekday: 'short', timeZone: 'Asia/Shanghai' }).format(new Date(`${date}T00:00:00+08:00`)),
    apply_stocks: [], apply_bonds: [], list_stocks: [], list_bonds: [] };
}

function mergeCalendarDays(...calendars) {
  const byDate = new Map();
  for (const calendar of calendars.flat()) {
    if (!calendar || !calendar.date) continue;
    const target = byDate.get(calendar.date) || calendarDay(calendar.date);
    for (const key of ['apply_stocks', 'apply_bonds', 'list_stocks', 'list_bonds']) {
      const existing = target[key] || [];
      const incoming = Array.isArray(calendar[key]) ? calendar[key] : [];
      const unique = new Map(existing.concat(incoming).map(item => [
        item.secu_code || item.code || item.name || '', item,
      ]));
      target[key] = [...unique.values()];
    }
    byDate.set(calendar.date, target);
  }
  return [...byDate.values()].sort((a, b) => String(a.date).localeCompare(String(b.date)));
}

function trimCalendar(calendar, days) {
  const start = new Date();
  const startText = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(start);
  const end = new Date(`${startText}T00:00:00+08:00`);
  end.setDate(end.getDate() + days);
  const endText = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(end);
  return (calendar || []).filter(day => {
    const date = String(day.date || '').slice(0, 10);
    return date >= startText && date < endText;
  });
}

async function loadPendingHkIpoFacts(days) {
  const { rows } = await ipoRepository.listUpcomingHkCalendar({ days });
  return rows.map(row => ({
    code: row.code,
    name: resolveHkIpoDisplayName(row),
    offer_close_date: row.offer_close_date,
    missing_fields: row.missing_fields,
  }));
}

async function loadStockCalendar(days, market = 'CN') {
  if (market === 'HK') {
    const { rows } = await ipoRepository.listHkCalendarWindow({ days });
    const groups = new Map();
    for (const row of rows) {
      if (!groups.has(row.date)) groups.set(row.date, calendarDay(row.date));
      const key = row.event_type === 'apply' ? 'apply_stocks' : 'list_stocks';
      groups.get(row.date)[key].push({
        code: row.code,
        name: resolveHkIpoDisplayName(row),
        secu_code: row.code,
        offer_open_at: row.offer_open_at,
        offer_close_at: row.offer_close_at,
        listing_at: row.listing_at,
        listing_date: row.listing_date,
        offer_phase: row.offer_phase,
        is_estimated: Boolean(row.is_estimated),
      });
    }
    return [...groups.values()];
  }

  const { rows } = await ipoRepository.listCnCalendarWindow({ days, market });
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.date)) groups.set(row.date, calendarDay(row.date));
    const key = row.event_type === 'apply' ? 'apply_stocks' : 'list_stocks';
    groups.get(row.date)[key].push({
      code: row.code,
      name: row.name,
      secu_code: row.code,
      instrument_id: row.instrument_id || null,
      listing_date: row.listing_date || null,
      is_estimated: Boolean(row.is_estimated),
    });
  }
  return [...groups.values()];
}

async function loadBondCalendar(days) {
  const { rows } = await ipoRepository.listRecentInstrumentEvents({ days });
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.date)) groups.set(row.date, calendarDay(row.date));
    const key = row.event_type === 'online_subscription' ? 'apply_bonds' : 'list_bonds';
    groups.get(row.date)[key].push({ code: row.code, name: row.name, secu_code: row.secu_code });
  }
  return [...groups.values()];
}

async function buildCalendarReport(code) {
  const bond = await getBondBySecurityCode(code);
  if (bond) {
    const eventResult = await ipoRepository.latestBondEvent({ instrumentId: bond.instrument_id });
    const event = eventResult.rows[0];
    if (!event) return '';
    const isApply = event.event_type === 'online_subscription';
    const found = { code: String(code).split('.')[0], name: bond.bond_name, date: event.date,
      key: isApply ? 'apply_bonds' : 'list_bonds' };
    const eventName = isApply ? '申购' : '上市';
    const lines = [
      `# 📄 单独分析 — ${found.name}（${found.code}）`, '', '## 日历信息',
      '- **类型**：新债', `- **事项**：${eventName}`, `- **日期**：${found.date || '暂无'}`,
      '', '## 基本资料',
      `- **债券评级**：${valueOrDash(bond.display_rating || bond.rating)}`,
      `- **发行规模**：${valueOrDash(bond.display_issue_size || bond.issue_size, '亿元')}`,
      `- **正股**：${valueOrDash(bond.stock_name)}${bond.stock_code ? `（${bond.stock_code}）` : ''}`,
      `- **转股价**：${valueOrDash(bond.display_conv_price || bond.conv_price, '元')}`,
      `- **申购日**：${valueOrDash(bond.onl_date)}`,
      `- **上市日**：${valueOrDash(bond.listing_date)}`,
    ];
    return lines.join('\n');
  }
  const latest = await ipoRepository.latestReportCalendar({  });
  const calendar = latest.rows[0]?.calendar || [];
  let found = null;
  for (const day of calendar) {
    for (const key of ['apply_stocks', 'apply_bonds', 'list_stocks', 'list_bonds']) {
      const item = (day[key] || []).find(entry => String(entry.code) === code);
      if (item) {
        found = { ...item, date: day.date, key };
        break;
      }
    }
    if (found) break;
  }
  if (!found || (found.key.endsWith('stocks') && isBeijingStock(code))) return '';

  const isBond = found.key.endsWith('bonds');
  const eventName = found.key.startsWith('apply_') ? '申购' : '上市';
  let lines = [
    `# 📄 单独分析 — ${found.name}（${code}）`,
    '',
    '## 日历信息',
    `- **类型**：${isBond ? '新债' : '新股'}`,
    `- **事项**：${eventName}`,
    `- **日期**：${found.date || '暂无'}`,
  ];

  if (isBond) {
    const row = await getBondBySecurityCode(code) || {};
    lines = lines.concat([
      '',
      '## 基本资料',
      `- **债券评级**：${valueOrDash(row.display_rating || row.rating)}`,
      `- **发行规模**：${valueOrDash(row.display_issue_size || row.issue_size, '亿元')}`,
      `- **正股**：${valueOrDash(row.stock_name)}${row.stock_code ? `（${row.stock_code}）` : ''}`,
      `- **转股价**：${valueOrDash(row.display_conv_price || row.conv_price, '元')}`,
      `- **申购日**：${valueOrDash(row.onl_date)}`,
      `- **上市日**：${valueOrDash(row.listing_date)}`,
    ]);
  } else {
    const detail = await ipoRepository.ipoHistoryDetail({ code });
    const row = detail.rows[0] || {};
    lines = lines.concat([
      '',
      '## 基本资料',
      `- **市场**：${valueOrDash(row.market_type)}`,
      `- **所属行业**：${valueOrDash(row.industry)}`,
      `- **发行价**：${valueOrDash(row.issue_price, '元')}`,
      `- **发行市盈率**：${valueOrDash(row.issue_pe)}`,
      `- **行业市盈率**：${valueOrDash(row.industry_pe)}`,
      `- **申购上限**：${valueOrDash(row.subscribe_upper_limit, '万股')}`,
      `- **申购日**：${valueOrDash(row.ipo_date)}`,
      `- **上市日**：${valueOrDash(row.listing_date)}`,
      `- **主营业务**：${valueOrDash(row.main_business)}`,
    ]);
  }
  return lines.join('\n');
}

// 最新报告（或指定日期 YYYYMMDD）：返回摘要 + Markdown + HTML
router.get('/report', asyncHandler(async (req, res) => {
  try {
    const date = req.query.date;
    let row;
    let total = null;
    if (date) {
      const r = await ipoRepository.reportByDate({ date: String(date) });
      row = r.rows[0];
    } else {
      const countResult = await ipoRepository.countCnHistoryTotal({  });
      total = countResult.rows[0] ? countResult.rows[0].total : 0;
      const r = await ipoRepository.latestReport({  });
      row = r.rows[0];
    }
    if (!row) return res.json({ report_date: null, summary: null, md: '', html: '' });
    const summary = typeof row.summary_json === 'string'
      ? JSON.parse(row.summary_json)
      : row.summary_json;
    res.json({ report_date: row.report_date, summary, md: row.md || '', html: row.html || '' });
  } catch (e) {
    res.status(500).json({ error: '读取打新报告失败' });
  }
}));

// 历史报告日期列表（前端历史下拉）
router.get('/reports', asyncHandler(async (req, res) => {
  try {
    const r = await ipoRepository.reportIndex({  });
    res.json(r.rows);
  } catch (e) {
    res.status(500).json({ error: '读取报告列表失败' });
  }
}));

// 打新历史（集思录式列表）
router.get('/history', asyncHandler(async (req, res) => {
  try {
    const type = req.query.type === 'bond' ? 'bond' : (req.query.type === 'hk_stock' ? 'hk_stock' : 'stock');
    const limit = Math.min(parseInt(req.query.limit || '50', 10) || 50, 200);
    const offset = Math.max(parseInt(req.query.offset || '0', 10) || 0, 0);
    let rows;
    let total = null;
    if (type === 'bond') {
      rows = await getBondHistoryList(limit);
    } else if (type === 'hk_stock') {
      const countResult = await ipoRepository.countHkHistoryTotal({  });
      total = countResult.rows[0] ? countResult.rows[0].total : 0;
      const r = await ipoRepository.listHkHistory({ limit, offset });
      rows = r.rows.map(row => ({
        ...row,
        hkipox_short_name: normalizeHkIpoShortName(row.hkipox_short_name),
        security_name_cn: resolveHkIpoDisplayName(row),
        current_subscription_signal: row.current_subscription_signal || {
          multiple: null, source: null, source_observed_at: null, collected_at: null, status: 'unavailable',
        },
        current_margin_signal: row.current_margin_signal || {
          amount_hkd: null, multiple: null, source: null, source_observed_at: null, collected_at: null, status: 'unavailable',
        },
        intraday_signal_history: Array.isArray(row.intraday_signal_history) ? row.intraday_signal_history : [],
        greenshoe_assessment: assessHkGreenshoe(row.greenshoe_details, row.greenshoe_protection_ratio),
      }));
    } else {
      // 集思录式列：代码/名称/发行价/发行PE/行业PE/行业/发行总数/申购上限/顶格申购需配市值/中签率%/募资/上市日/首日涨幅
      // 预测涨幅：关联 predictions 表（取该代码最新一条有效预测），无预测则显示空
      const countResult = await ipoRepository.countCnHistoryFiltered({  });
      total = countResult.rows[0] ? countResult.rows[0].total : 0;
      const r = await ipoRepository.listCnHistory({ limit, offset });
      rows = r.rows;
    }
    if (type !== 'bond') rows = await attachFirstDayPerformance(rows, type === 'hk_stock' ? 'HK' : 'CN', {
      refresh: ['1', 'force'].includes(req.query.refresh_quotes), force: req.query.refresh_quotes === 'force',
    });
    const formalGate = type === 'hk_stock' ? await getHkFormalGateStatus() : null;
    res.json({ type, rows, ...(total !== null ? { total, limit, offset } : {}), ...(formalGate ? { formal_gate: formalGate } : {}) });
  } catch (e) {
    res.status(500).json({ error: '读取打新历史失败' });
  }
}));

// 打新日历：未来 N 天申购/上市日（股票来自 ipo_history，新债来自标准事件表）
router.get('/calendar', asyncHandler(async (req, res) => {
  try {
    const days = Math.min(parseInt(req.query.days || '30', 10) || 30, 90);
    const market = String(req.query.market || 'CN').toUpperCase();
    const selectedMarket = ['CN', 'HK', 'ALL'].includes(market) ? market : 'CN';
    const cnCalendar = selectedMarket === 'HK' ? [] : await loadStockCalendar(days);
    const [hkCalendar, bondCalendar, pendingHkStocks] = await Promise.all([
      selectedMarket === 'CN' ? [] : loadStockCalendar(days, 'HK'),
      selectedMarket === 'HK' ? [] : loadBondCalendar(days),
      selectedMarket === 'CN' ? [] : loadPendingHkIpoFacts(days),
    ]);
    const calendar = mergeCalendarDays(cnCalendar, hkCalendar, bondCalendar);
    const asOfDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
    res.json({
      days,
      market: selectedMarket,
      calendar,
      pending_hk_stocks: pendingHkStocks,
      as_of_date: asOfDate,
      integrity: {
        complete: true,
        market: selectedMarket,
        days,
      },
    });
  } catch (e) {
    res.status(500).json({ error: '读取打新日历失败' });
  }
}));

// 个股单独分析日报：从 ipo-report/individual/<code>.md 读取
router.get('/report/code', asyncHandler(async (req, res) => {
  try {
    const code = String(req.query.code || '');
    if (!/^[0-9A-Za-z.]+$/.test(code)) {
      return res.status(400).json({ error: '非法 code' });
    }
    const hkCode = /^\d{1,5}(?:\.HK)?$/i.test(code)
      ? `${String(code).replace(/\.HK$/i, '').padStart(5, '0')}.HK` : null;
    if (hkCode) {
      const fact = await ipoRepository.reportFactByCode({ hkCode });
      if (fact.rows[0]) {
        const row = fact.rows[0];
        row.security_name_cn = resolveHkIpoDisplayName(row);
        const lines = [
          `# 📄 港股 IPO 事实 — ${row.security_name_cn || row.security_name || '中文名待补'}（${hkCode}）`, '',
          '## 当前状态', `- **阶段**：${row.ipo_status || 'active'}`, `- **板块**：${row.market_type || '待补全'}`,
          '', '## 关键日期', `- **公开发售开始**：${row.offer_open_date || '待公告'}`, `- **公开发售结束**：${row.offer_close_date || '待公告'}`,
          `- **定价日**：${row.pricing_date || (row.expected_pricing_date ? `预计 ${row.expected_pricing_date}` : '待公告')}`,
          `- **配售结果**：${row.allotment_date || (row.expected_allotment_date ? `预计 ${row.expected_allotment_date}` : '待公告')}`,
          `- **上市日**：${row.listing_date || (row.expected_listing_date ? `预计 ${row.expected_listing_date}` : '待公告')}`,
          '', '## 申购事实', `- **招股价格口径**：${row.prospectus_price_type === 'maximum_only' && row.issue_price_high != null
            ? `最高发售价 ${row.issue_price_high} 港元（非最终发行价）`
            : row.issue_price_low == null ? '待公告'
              : `${row.issue_price_low}–${row.issue_price_high == null ? row.issue_price_low : row.issue_price_high} 港元（招股资料）`}`,
          `- **最终发行价**：${row.issue_price_final == null ? '待公告' : row.issue_price_final + ' 港元'}`,
          `- **每手股数**：${row.lot_size_shares == null ? '待公告' : row.lot_size_shares}`, `- **每手资金**：${row.lot_amount_hkd == null ? '待公告' : row.lot_amount_hkd + ' 港元'}`,
          `- **申请费用（含佣金及征费）**：${row.application_fee_hkd == null ? '待公告' : row.application_fee_hkd + ' 港元'}`, `- **经纪佣金**：${row.brokerage_fee_hkd == null ? '待公告' : row.brokerage_fee_hkd + ' 港元'}`,
          `- **申购期认购倍数**：${row.current_subscription_signal?.multiple == null ? '暂无可验证数据' : row.current_subscription_signal.multiple + ' 倍（来源：' + (row.current_subscription_signal.source || '外部来源') + '）'}`,
          `- **申购期预计孖展倍数**：${row.current_margin_signal?.multiple == null ? '暂无可验证数据' : row.current_margin_signal.multiple + ' 倍（来源：' + (row.current_margin_signal.source || '外部来源') + '）'}`,
          `- **最终超额认购倍数**：${row.oversubscribe_multiple == null ? '待配售结果' : row.oversubscribe_multiple + ' 倍'}`,
          `- **绿鞋判断**：${assessHkGreenshoe(row.greenshoe_details, null)}`,
          `- **利弗莫尔暗盘涨幅**：${row.livermore_grey_market_change_pct == null ? '暂无' : row.livermore_grey_market_change_pct + '%'}`,
          `- **富途暗盘涨幅**：${row.futu_grey_market_change_pct == null ? '暂无' : row.futu_grey_market_change_pct + '%'}`,
          '', '## 研究状态', '- 官方事实与市场参考信号分开显示；研究评分与正式建议待历史样本、质量门禁和回测完成后开放。',
          `- **事实更新时间**：${row.facts_published_at || '暂无'}`,
        ];
        return res.json({ code: hkCode, market: 'HK', stage: 'facts', offer_phase: row.offer_phase,
          expected_events: { pricing_date: row.expected_pricing_date, allotment_date: row.expected_allotment_date, listing_date: row.expected_listing_date },
          current_subscription_signal: row.current_subscription_signal || { multiple: null, source: null, source_observed_at: null, collected_at: null, status: 'unavailable' },
          current_margin_signal: row.current_margin_signal || { amount_hkd: null, multiple: null, source: null, source_observed_at: null, collected_at: null, status: 'unavailable' },
          intraday_signal_history: Array.isArray(row.intraday_signal_history) ? row.intraday_signal_history : [],
          final_public_oversubscription: row.oversubscribe_multiple,
          score: null, advice: null, md: lines.join('\n') });
      }
    }
    const liveCn = await buildCnStockLiveReport(code);
    if (liveCn) {
      return res.json({ code, market: 'CN', stage: 'facts', score: null, advice: null, md: liveCn });
    }
    // 数据库报告会随补数和重新生成及时更新；仓库内单债文件只是部署兜底，不能遮住新数据。
    const reports = await ipoRepository.reportMarkdownByCode({ pattern: `%${code}%` });
    for (const row of reports.rows) {
      const section = extractCodeReport(row.md, code);
      if (section) {
        return res.json({ code, md: codeReportWithFooter(row.md, code) });
      }
    }
    const file = path.join(__dirname, '..', '..', 'ipo-report', 'individual', code + '.md');
    if (fs.existsSync(file)) {
      const md = fs.readFileSync(file, 'utf-8');
      return res.json({ code, md: codeReportWithFooter(md, code) });
    }
    const calendarReport = await buildCalendarReport(code);
    res.json({ code, md: calendarReport });
  } catch (e) {
    res.status(500).json({ error: '读取个股报告失败' });
  }
}));

// #299：A 股新股上市提醒订阅接口（复用 security_event_subscriptions，严格按登录主体隔离）
router.get('/listing-reminders', requireLogin, asyncHandler(async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  const subjectId = req.authUser && req.authUser.subject_identity;
  if (!subjectId) return res.status(401).json({ error: '缺少有效登录主体' });
  const subService = require('../application/securityEventSubscriptionService');
  const data = await subService.read(subjectId);
  const instrumentIds = (data.rules || [])
    .filter(r => r.scope === 'instrument' && r.eventKind === 'ipo_listing' && r.instrumentId)
    .map(r => String(r.instrumentId));
  res.json({ instrumentIds, revision: data.revision });
}));

router.post('/listing-reminders/:instrumentId', requireLogin, asyncHandler(async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  const subjectId = req.authUser && req.authUser.subject_identity;
  if (!subjectId) return res.status(401).json({ error: '缺少有效登录主体' });
  const instrumentId = String(req.params.instrumentId || '').trim();
  if (!/^\d+$/.test(instrumentId)) return res.status(400).json({ error: '无效的证券 ID' });
  const subscribed = req.body && req.body.subscribed !== false;
  const subService = require('../application/securityEventSubscriptionService');

  for (let attempt = 0; attempt < 2; attempt++) {
    const current = await subService.read(subjectId);
    const rules = (current.rules || []).map(r => ({
      scope: r.scope,
      instrumentId: r.scope === 'instrument' ? String(r.instrumentId) : null,
      eventKind: r.eventKind,
      minimumLevel: r.minimumLevel || 'normal',
    }));
    const existsIdx = rules.findIndex(r => r.scope === 'instrument' && r.eventKind === 'ipo_listing' && r.instrumentId === instrumentId);
    if (subscribed && existsIdx < 0) {
      rules.push({ scope: 'instrument', instrumentId, eventKind: 'ipo_listing', minimumLevel: 'important' });
    } else if (!subscribed && existsIdx >= 0) {
      rules.splice(existsIdx, 1);
    }
    try {
      const saved = await subService.save(subjectId, { expectedRevision: current.revision, rules });
      const active = (saved.rules || []).some(r => r.scope === 'instrument' && r.eventKind === 'ipo_listing' && String(r.instrumentId) === instrumentId);
      return res.json({ ok: true, instrumentId, subscribed: active, revision: saved.revision });
    } catch (err) {
      if (err && err.status === 409 && attempt === 0) continue;
      const status = err && err.status ? err.status : 500;
      if (status >= 500) throw err;
      return res.status(status).json({ error: err.message });
    }
  }
}));

module.exports = router;
module.exports.mergeCalendarDays = mergeCalendarDays;
module.exports.assessHkGreenshoe = assessHkGreenshoe;
module.exports.hkOfferPhaseSql = ipoRepository.hkOfferPhaseSql;
module.exports.resolveHkIpoDisplayName = resolveHkIpoDisplayName;

module.exports.stockFieldStatusSql = ipoRepository.stockFieldStatusSql;

// 社群会员持仓分析：财报复核与披露基线服务（2026-12-04，方案 §12.5）
// 职责：只读站内已落库财报与转债正股关联，判定「不适用 / 无法确认 / 最新 / 已有新财报 / 同日待确认」，
// 严禁在报告打开或预览时触发任何外部采集。0 SQL（全部通过 holdingsReviewRepository 读取）。
const repo = require('../repositories/holdingsReviewRepository');

const NON_EQUITY_ASSET_CLASSES = new Set(['etf', 'fund', 'bond', 'repo', 'cash', 'money_fund', 'index', 'option', 'future']);
const NON_EQUITY_LABEL_RE = /(?:ETF|LOF|QDII|场内基金|货币基金|债券基金|开放式基金|逆回购|国债|企债|普通债|理财|现金)/i;

function shanghaiTodayStr(now) {
  const d = now instanceof Date ? now : new Date();
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  const map = {};
  parts.forEach(function (p) { map[p.type] = p.value; });
  return map.year + '-' + map.month + '-' + map.day;
}

function shanghaiDateOf(ts) {
  if (!ts) return '';
  if (typeof ts === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(ts.trim())) return ts.trim();
  const d = ts instanceof Date ? ts : new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return shanghaiTodayStr(d);
}

function isTruthyFlag(val) {
  if (val === true || val === 1) return true;
  const s = String(val == null ? '' : val).trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes' || s === 'y';
}

function isConvertibleBondHolding(holding, inst) {
  if (inst && inst.asset_class === 'convertible_bond') return true;
  const label = String(holding.assetType || '') + ' ' + String(holding.subtype || '');
  if (/转债|可转债/.test(label)) return true;
  const code = String(holding.code || '').toUpperCase();
  return /^(110|111|113|118|123|127|128)\d{3}(\.(SH|SZ))?$/.test(code);
}

function isNotApplicableHolding(holding, inst) {
  if (isConvertibleBondHolding(holding, inst)) return false;
  if (inst && NON_EQUITY_ASSET_CLASSES.has(String(inst.asset_class || '').toLowerCase())) {
    return true;
  }
  const label = String(holding.assetType || '') + ' ' + String(holding.subtype || '') + ' ' + String(holding.name || '');
  if (NON_EQUITY_LABEL_RE.test(label)) return true;
  const code = String(holding.code || '').toUpperCase();
  // 常见 A 股场内 ETF / 逆回购 / 普通债代码前缀
  if (/^(51|56|58|159|16|1318|204)\d+/.test(code)) return true;
  return false;
}

// 复用财报仓储的分市场隔离口径：A/H 市场互不串版
function reportMatchesMarket(row, market) {
  const m = String(market || '').toUpperCase();
  const code = String(row.payload_ts_code || '').toUpperCase();
  if (code.endsWith('.HK')) return m === 'HK';
  if (/^[0-9]{6}\.(SH|SZ|BJ)$/.test(code)) return m === 'CN';
  // 未标注 ts_code 的历史记录仅在同市场下保留
  return m === 'CN' || m === 'HK';
}

function actualDisclosureDateOf(row) {
  const fAnn = row.f_ann_date && /^\d{4}-\d{2}-\d{2}$/.test(row.f_ann_date) ? row.f_ann_date : '';
  const ann = row.announced_at && /^\d{4}-\d{2}-\d{2}$/.test(row.announced_at) ? row.announced_at : '';
  return fAnn || ann || '';
}

function hasExplicitCorrectionEvidence(row) {
  if (!row) return false;
  if (String(row.update_flag || '').trim() === '1') return true;
  if (isTruthyFlag(row.payload_is_restated) || isTruthyFlag(row.payload_restated) || isTruthyFlag(row.payload_correction_flag)) {
    return true;
  }
  return false;
}

// 选取某公司某市场下「在查询时点已实际披露」的最新财报
function pickLatestDisclosedReport(rows, market, todayCN) {
  const matched = (rows || []).filter(function (r) {
    if (!reportMatchesMarket(r, market)) return false;
    const discDate = actualDisclosureDateOf(r);
    // 预约披露日（晚于今天）或缺少实际披露日期不视为已披露新报
    if (!discDate || discDate > todayCN) return false;
    return true;
  });
  if (!matched.length) return null;
  // rows 已按 period_end DESC, coverage_complete, report_type='1', disclosure DESC, update_flag DESC, report_id DESC 排序
  const top = matched[0];
  return {
    reportId: String(top.report_id),
    companyId: String(top.company_id),
    market: String(market || '').toUpperCase(),
    reportKind: top.report_kind || '',
    statementScope: top.statement_scope || 'consolidated',
    periodEnd: top.period_end || '',
    periodType: top.period_type || 'unknown',
    announcedAt: top.announced_at || '',
    fAnnDate: top.f_ann_date || '',
    actualDisclosureDate: actualDisclosureDateOf(top),
    reportType: top.report_type || '',
    updateFlag: String(top.update_flag || ''),
    explicitCorrection: hasExplicitCorrectionEvidence(top),
    sourceCode: top.source_code || '',
    sourceVersion: top.source_version || '',
  };
}

function buildBaselineFromLatest(holding, target, latest, watermarkDate) {
  return {
    secKey: holding.secKey,
    code: holding.code,
    name: holding.name,
    applicability: target.applicability, // 'applicable' | 'not_applicable' | 'unverifiable'
    targetKind: target.targetKind,       // 'stock' | 'convertible_bond_underlying' | 'none'
    underlyingCode: target.underlyingCode || '',
    companyId: target.companyId || '',
    market: target.market || '',
    reason: target.reason || '',
    watermarkDate: watermarkDate || '',
    report: latest ? {
      reportId: latest.reportId,
      reportKind: latest.reportKind,
      statementScope: latest.statementScope,
      periodEnd: latest.periodEnd,
      periodType: latest.periodType,
      actualDisclosureDate: latest.actualDisclosureDate,
      updateFlag: latest.updateFlag,
      explicitCorrection: latest.explicitCorrection,
      sourceCode: latest.sourceCode,
      sourceVersion: latest.sourceVersion,
    } : null,
  };
}

// 对比当前已披露最新财报与已锁定/发布基线
function compareWithBaseline(latest, baselineReport, publishedDateCN, watermarkDate) {
  if (!latest) {
    return {
      status: 'unverifiable',
      alert: false,
      label: '无法确认是否有新披露',
      reason: '站内暂无已确认披露的财报记录',
      watermarkDate: watermarkDate || '',
      latestReport: null,
    };
  }

  // 场景 A：发布/锁定时已有财报基线
  if (baselineReport && baselineReport.periodEnd) {
    if (latest.periodEnd > baselineReport.periodEnd) {
      return {
        status: 'new_report',
        alert: true,
        label: '已有新财报，原分析建议可能失效，建议重新评估',
        reason: '已披露更新报告期（' + latest.periodEnd + '，披露日 ' + latest.actualDisclosureDate + '）',
        watermarkDate: watermarkDate || '',
        latestReport: latest,
      };
    }
    if (latest.periodEnd < baselineReport.periodEnd) {
      // 历史回填不会触发提醒
      return {
        status: 'up_to_date',
        alert: false,
        label: '暂无新财报',
        reason: '',
        watermarkDate: watermarkDate || '',
        latestReport: latest,
      };
    }
    // 同一报告期（latest.periodEnd === baselineReport.periodEnd）
    const becameCorrected = latest.explicitCorrection && !baselineReport.explicitCorrection;
    const laterDisclosureDate = latest.actualDisclosureDate && baselineReport.actualDisclosureDate
      && latest.actualDisclosureDate > baselineReport.actualDisclosureDate;
    const sameSourceOrExplicit = latest.explicitCorrection || (latest.sourceCode && latest.sourceCode === baselineReport.sourceCode);
    if (becameCorrected || (laterDisclosureDate && sameSourceOrExplicit)) {
      return {
        status: 'corrected_report',
        alert: true,
        label: '已有新财报，原分析建议可能失效，建议重新评估',
        reason: '同一报告期（' + latest.periodEnd + '）存在财报更正/再披露（披露日 ' + latest.actualDisclosureDate + '）',
        watermarkDate: watermarkDate || '',
        latestReport: latest,
      };
    }
    // 重复抓取、来源切换、入库时间变化均不触发
    return {
      status: 'up_to_date',
      alert: false,
      label: '暂无新财报',
      reason: '',
      watermarkDate: watermarkDate || '',
      latestReport: latest,
    };
  }

  // 场景 B：发布时无基线，仅可证明在建议发布后披露或更正的财报才提示
  if (publishedDateCN) {
    if (latest.actualDisclosureDate > publishedDateCN) {
      return {
        status: 'new_report',
        alert: true,
        label: '已有新财报，原分析建议可能失效，建议重新评估',
        reason: '建议发布后新披露财报（' + latest.periodEnd + '，披露日 ' + latest.actualDisclosureDate + '）',
        watermarkDate: watermarkDate || '',
        latestReport: latest,
      };
    }
    if (latest.actualDisclosureDate === publishedDateCN) {
      if (latest.explicitCorrection) {
        return {
          status: 'corrected_report',
          alert: true,
          label: '已有新财报，原分析建议可能失效，建议重新评估',
          reason: '建议发布当日存在明确更正披露（' + latest.periodEnd + '，披露日 ' + latest.actualDisclosureDate + '）',
          watermarkDate: watermarkDate || '',
          latestReport: latest,
        };
      }
      return {
        status: 'pending_confirm',
        alert: false,
        needsConfirm: true,
        label: '同日披露，待确认先后顺序',
        reason: '财报披露日（' + latest.actualDisclosureDate + '）与建议发布日相同且缺少先后顺序证据',
        watermarkDate: watermarkDate || '',
        latestReport: latest,
      };
    }
    // 历史补采（actualDisclosureDate < publishedDateCN）不触发
    return {
      status: 'up_to_date',
      alert: false,
      label: '暂无新财报',
      reason: '',
      watermarkDate: watermarkDate || '',
      latestReport: latest,
    };
  }

  return {
    status: 'up_to_date',
    alert: false,
    label: '已核对当前最新财报',
    reason: '',
    watermarkDate: watermarkDate || '',
    latestReport: latest,
  };
}

// 为一组持仓明细计算当前财报基线（用于草稿锁定 / 报告发布 / 打开报告时只读复核）
async function evaluateHoldingsFinancials(options, executor) {
  const opts = options || {};
  const holdings = Array.isArray(opts.holdings) ? opts.holdings : [];
  const existingBaselines = Array.isArray(opts.baselines) ? opts.baselines : [];
  const publishedDateCN = opts.publishedAt ? shanghaiDateOf(opts.publishedAt) : '';
  const todayCN = opts.todayCN || shanghaiTodayStr(opts.now);

  const baselineMap = new Map();
  existingBaselines.forEach(function (b) {
    if (b && b.secKey) baselineMap.set(b.secKey, b);
  });

  if (!holdings.length) {
    return {
      checkedAt: new Date().toISOString(),
      hasAlert: false,
      alertCount: 0,
      pendingConfirmCount: 0,
      items: [],
      baselines: [],
    };
  }

  const canonicalCodes = [];
  const instrumentIds = [];
  holdings.forEach(function (h) {
    if (h.secKey && !String(h.secKey).startsWith('I')) canonicalCodes.push(String(h.secKey).toUpperCase());
    else if (h.code) canonicalCodes.push(String(h.code).toUpperCase());
    if (h.instrumentId && /^\d+$/.test(String(h.instrumentId))) instrumentIds.push(Number(h.instrumentId));
  });

  const resolvedRows = await repo.resolveInstrumentsByCodesAndIds(canonicalCodes, instrumentIds, executor);
  const byCode = new Map();
  const byId = new Map();
  resolvedRows.forEach(function (r) {
    if (r.canonical_code) byCode.set(String(r.canonical_code).toUpperCase(), r);
    if (r.instrument_id) byId.set(String(r.instrument_id), r);
  });

  const targets = holdings.map(function (h) {
    const inst = (h.instrumentId && byId.get(String(h.instrumentId)))
      || byCode.get(String(h.secKey || '').toUpperCase())
      || byCode.get(String(h.code || '').toUpperCase())
      || null;

    if (isNotApplicableHolding(h, inst)) {
      return {
        holding: h,
        applicability: 'not_applicable',
        targetKind: 'none',
        reason: '该品种无上市公司财报对应关系，不适用财报复核',
      };
    }

    if (isConvertibleBondHolding(h, inst)) {
      if (!inst || !inst.stock_instrument_id || !inst.stock_company_id) {
        return {
          holding: h,
          applicability: 'unverifiable',
          targetKind: 'convertible_bond_underlying',
          reason: '转债正股关联缺失，无法确认是否有新披露',
        };
      }
      const mkt = String(inst.stock_market || '').toUpperCase();
      if (mkt !== 'CN' && mkt !== 'HK') {
        return {
          holding: h,
          applicability: 'unverifiable',
          targetKind: 'convertible_bond_underlying',
          underlyingCode: inst.stock_canonical_code || '',
          reason: '正股市场暂未覆盖财报复核',
        };
      }
      return {
        holding: h,
        applicability: 'applicable',
        targetKind: 'convertible_bond_underlying',
        underlyingCode: inst.stock_canonical_code || '',
        companyId: String(inst.stock_company_id),
        market: mkt,
      };
    }

    const market = String((inst && inst.market) || h.market || '').toUpperCase();
    if (market !== 'CN' && market !== 'HK') {
      return {
        holding: h,
        applicability: 'unverifiable',
        targetKind: 'none',
        market: market,
        reason: '站内财报暂未覆盖该市场',
      };
    }
    if (!inst || !inst.company_id) {
      return {
        holding: h,
        applicability: 'unverifiable',
        targetKind: 'stock',
        market: market,
        reason: '站内缺少该证券的公司财报关联，无法确认是否有新披露',
      };
    }
    return {
      holding: h,
      applicability: 'applicable',
      targetKind: 'stock',
      companyId: String(inst.company_id),
      market: market,
    };
  });

  const companyIds = Array.from(new Set(
    targets.filter(function (t) { return t.applicability === 'applicable' && t.companyId; })
      .map(function (t) { return t.companyId; })
  ));

  const [reportRows, watermarkRows] = await Promise.all([
    repo.selectVisibleFinancialReportsForCompanies(companyIds, executor),
    repo.selectFinancialSyncWatermarks(companyIds, executor),
  ]);

  const reportsByCompany = new Map();
  reportRows.forEach(function (r) {
    const cid = String(r.company_id);
    if (!reportsByCompany.has(cid)) reportsByCompany.set(cid, []);
    reportsByCompany.get(cid).push(r);
  });

  const watermarkByCompany = new Map();
  watermarkRows.forEach(function (w) {
    watermarkByCompany.set(String(w.company_id), w.last_success_date || '');
  });

  const items = [];
  const nextBaselines = [];
  let alertCount = 0;
  let pendingConfirmCount = 0;

  targets.forEach(function (t) {
    const h = t.holding;
    const prevBase = baselineMap.get(h.secKey) || null;
    const watermarkDate = t.companyId ? (watermarkByCompany.get(t.companyId) || '') : '';

    if (t.applicability === 'not_applicable') {
      items.push({
        secKey: h.secKey,
        code: h.code,
        name: h.name,
        status: 'not_applicable',
        alert: false,
        needsConfirm: false,
        label: '不适用',
        reason: t.reason,
        watermarkDate: '',
        baselineReport: null,
        latestReport: null,
      });
      nextBaselines.push(buildBaselineFromLatest(h, t, null, ''));
      return;
    }

    if (t.applicability === 'unverifiable') {
      items.push({
        secKey: h.secKey,
        code: h.code,
        name: h.name,
        status: 'unverifiable',
        alert: false,
        needsConfirm: false,
        label: '无法确认是否有新披露',
        reason: t.reason,
        watermarkDate: watermarkDate,
        baselineReport: prevBase ? prevBase.report : null,
        latestReport: null,
      });
      nextBaselines.push(buildBaselineFromLatest(h, t, null, watermarkDate));
      return;
    }

    const latest = pickLatestDisclosedReport(reportsByCompany.get(t.companyId) || [], t.market, todayCN);
    const cmp = compareWithBaseline(latest, prevBase ? prevBase.report : null, publishedDateCN, watermarkDate);
    if (cmp.alert) alertCount += 1;
    if (cmp.needsConfirm) pendingConfirmCount += 1;
    items.push({
      secKey: h.secKey,
      code: h.code,
      name: h.name,
      underlyingCode: t.underlyingCode || '',
      market: t.market,
      status: cmp.status,
      alert: Boolean(cmp.alert),
      needsConfirm: Boolean(cmp.needsConfirm),
      label: cmp.label,
      reason: cmp.reason,
      watermarkDate: cmp.watermarkDate || watermarkDate,
      baselineReport: prevBase ? prevBase.report : null,
      latestReport: cmp.latestReport,
    });
    nextBaselines.push(buildBaselineFromLatest(h, t, latest, watermarkDate));
  });

  return {
    checkedAt: new Date().toISOString(),
    hasAlert: alertCount > 0,
    alertCount: alertCount,
    pendingConfirmCount: pendingConfirmCount,
    bannerText: alertCount > 0 ? '已有新财报，原分析建议可能失效，建议重新评估' : '',
    items: items,
    baselines: nextBaselines,
  };
}

module.exports = {
  shanghaiTodayStr,
  shanghaiDateOf,
  evaluateHoldingsFinancials,
};

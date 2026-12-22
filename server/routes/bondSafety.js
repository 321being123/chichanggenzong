const express = require('express');
const { createHash } = require('crypto');
const router = express.Router();
const asyncHandler = require('../middleware/async');
const rateLimit = require('../middleware/rateLimit');
const { requireLogin, optionalLogin, requirePermission } = require('../middleware/auth');
const { RATINGS } = require('../services/bondSafety');
const { getLatestSnapshot, refreshBondSafety } = require('../services/bondSafetyService');
const { isConfigured } = require('../services/bondSafetyFetcher');
const { getLatestCallStateBySecurityCodes } = require('../services/convertibleBondRedemptionService');
const { filterAndSortRows, buildBondSafetyWorkbook } = require('../services/bondSafetyExport');
const { auditEvent } = require('../db');
const bondSafetyRepository = require('../repositories/bondSafetyRepository');
const { getDatasetMetadata } = require('../services/datasetPartitions');
const { publishJobDatasets } = require('../services/datasetPartitionRegistry');
const bondAnalysisRepository = require('../repositories/bondAnalysisRepository');
const { normalizeBondCode } = require('../services/convertibleBondAnalysis');
const { applyPublicCache } = require('../middleware/publicCache');

router.get('/bonds', asyncHandler(async (req, res) => {
  const requestedRating = String(req.query.rating || '').trim();
  const summaryView = String(req.query.view || '').toLowerCase() === 'summary';
  if (requestedRating && !RATINGS.includes(requestedRating)) {
    return res.status(400).json({ error: '未知的安全性评级' });
  }
  const snapshot = await getLatestSnapshot({ includeChangePct: !summaryView, includeMarketQuotes: !summaryView });
  const partition = await getDatasetMetadata('bond_safety_snapshot', 'CN');
  // 完整列表还会附加强赎状态；把其最新计算/公告更新时间和行情水位纳入版本，
  // 避免安全性快照未变但 call_status 已变化时错误返回 304。
  let callStateVersion = '';
  if (!summaryView) {
    try {
      const row = await bondSafetyRepository.readCallStateWatermark();
      callStateVersion = row
        ? [row.trigger_calculated_at, row.event_updated_at, row.event_id,
          row.market_trade_date].join('|')
        : '';
    } catch (e) {
      // 兼容旧库：状态版本查询失败不阻断原有列表读取，部署后由日志和 nginx 验收发现。
    }
  }
  const currentDateCN = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
  const quoteVersion = snapshot && !summaryView
    ? createHash('sha256').update(JSON.stringify((snapshot.data || []).map(row => [row.market_quote, row.stock_market_quote]))).digest('hex')
    : '';
  const cacheVersion = [snapshot && snapshot.refreshed_at, snapshot && snapshot.source_updated_at,
    partition.data_as_of, partition.published_at, requestedRating || 'all', summaryView ? 'summary' : 'full',
    currentDateCN, callStateVersion, quoteVersion, 'safety-change-pct-v1', 'safety-maturity-v1'].join('|');
  if (applyPublicCache(req, res, cacheVersion)) return;
  if (!snapshot) {
    return res.json({
      configured: isConfigured(),
      snapshot_available: false,
      status_reason: 'NO_SNAPSHOT',
      updated_at: null,
      source_updated_at: null,
      count: 0,
      total: 0,
      data: [],
      diagnostics: null,
      data_as_of: partition.data_as_of,
      published_at: partition.published_at,
      is_stale: partition.is_stale,
      stale_reason: partition.stale_reason,
    });
  }
  if (!Array.isArray(snapshot.data)) {
    return res.status(500).json({
      error: '可转债安全性快照数据损坏，请等待后台重算或稍后重试',
      code: 'BOND_SAFETY_SNAPSHOT_CORRUPTED',
      snapshot_available: false,
      snapshot_corrupted: true,
    });
  }
  const allData = snapshot.data;
  if (summaryView) {
    const filtered = requestedRating ? allData.filter(row => row.safety === requestedRating) : allData;
    // 分类加总必须等于当前范围总数；未评级/未知归入“未评级”，不静默丢弃（2026-10-21 审查 P-8）
    const safetyCounts = { '安全': 0, '低风险': 0, '中风险': 0, '高风险': 0, '未评级': 0 };
    filtered.forEach(row => {
      const key = Object.prototype.hasOwnProperty.call(safetyCounts, row.safety) ? row.safety : '未评级';
      safetyCounts[key]++;
    });
    return res.json({
      configured: isConfigured(),
      snapshot_available: true,
      updated_at: snapshot.refreshed_at,
      source_updated_at: snapshot.source_updated_at,
      count: filtered.length,
      total: filtered.length,
      data: [],
      safety_counts: safetyCounts,
      diagnostics: snapshot.diagnostics || null,
      data_as_of: partition.data_as_of || (snapshot.source_updated_at ? String(snapshot.source_updated_at).slice(0, 10) : null),
      published_at: partition.published_at,
      is_stale: partition.is_stale,
      stale_reason: partition.stale_reason,
    });
  }
  const callStates = await getLatestCallStateBySecurityCodes(allData.map(row => row.bond_code));
  // 名称旁的到期提醒按证券代码批量读到期日；快照不扩建字段，失败时只少一个到期标记。
  let maturityByCode = new Map();
  try {
    maturityByCode = await bondSafetyRepository.selectMaturityDatesByCodes({ codes: allData.map(row => row.bond_code) });
  } catch (e) {
    maturityByCode = new Map();
  }
  const enriched = allData.map(row => {
    const code = String(row.bond_code || '').trim().toUpperCase().replace(/\.(SH|SZ|BJ|HK)$/, '');
    const callState = callStates.get(code);
    return { ...row, call_status: callState ? callState.business_status : 'incomplete', maturity_date: maturityByCode.get(code) || null };
  });
  const data = requestedRating ? enriched.filter(row => row.safety === requestedRating) : enriched;
  res.json({
    configured: isConfigured(),
    updated_at: snapshot.refreshed_at,
    source_updated_at: snapshot.source_updated_at,
    count: data.length,
    total: enriched.length,
    data,
    diagnostics: snapshot.diagnostics || null,
    data_as_of: partition.data_as_of || (snapshot.source_updated_at ? String(snapshot.source_updated_at).slice(0, 10) : null),
    published_at: partition.published_at,
    is_stale: partition.is_stale,
    stale_reason: partition.stale_reason,
  });
}));

router.get('/export', rateLimit({
  windowMs: 60 * 1000,
  max: 12,
  message: '导出过于频繁，请 1 分钟后再试',
}), optionalLogin, asyncHandler(async (req, res) => {
  const snapshot = await getLatestSnapshot({ includeChangePct: true, includeMarketQuotes: true });
  if (!snapshot) return res.status(404).json({ error: '尚无可导出的安全性快照' });
  const rows = filterAndSortRows(Array.isArray(snapshot.data) ? snapshot.data : [], req.query);
  // #301：仅登录态读取本人真实持仓转债代码给 Excel 标黄；查询异常不阻断导出。
  let heldCodes = [];
  const username = (req.authUser && req.authUser.username) || (req.session && req.session.user) || '';
  if (username) {
    try {
      const owned = await bondAnalysisRepository.listOwnedSecurities({ username });
      heldCodes = (owned || [])
        .filter(row => row && row.held && normalizeBondCode(row.code))
        .map(row => row.code);
    } catch (e) {
      console.warn('[bond-safety-export] load held bond codes failed:', e && e.message ? e.message : e);
    }
  }
  const workbook = await buildBondSafetyWorkbook(rows, { heldCodes });
  const buffer = await workbook.xlsx.writeBuffer();
  const filename = `可转债安全性评估_${new Date().toISOString().slice(0, 10)}.xlsx`;
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
  res.setHeader('Content-Length', buffer.length);
  res.end(Buffer.from(buffer));
}));

router.post('/refresh', requirePermission('jobs.run'), asyncHandler(async (req, res) => {
  try {
    const result = await refreshBondSafety('manual:' + req.session.user, { readOnly: true });
    if (result.skipped) {
      await auditEvent({ actor: req.session.user, action: 'bond_safety_refresh', target: 'all', result: 'failure', requestId: req.id, detail: '已有刷新任务正在运行' });
      return res.status(409).json({ error: '已有刷新任务正在运行，请稍后再试' });
    }
    await publishJobDatasets('bond_safety_refresh', String(result.dataAsOf || new Date().toISOString()).slice(0, 10), result);
    await auditEvent({ actor: req.session.user, action: 'bond_safety_refresh', target: 'all', result: 'success', requestId: req.id, metadata: { count: result.snapshot ? result.snapshot.row_count : 0 } });
    res.json({ ok: true, updated_at: result.snapshot.refreshed_at, count: result.snapshot.row_count });
  } catch (error) {
    console.error('[bond-safety] 手动刷新失败:', error.message);
    await auditEvent({ actor: req.session.user, action: 'bond_safety_refresh', target: 'all', result: 'failure', requestId: req.id, detail: error.message || '刷新失败' });
    res.status(502).json({ error: '刷新失败，已继续使用上一份有效数据' });
  }
}));

module.exports = router;

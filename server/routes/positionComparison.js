// ========== 仓位对比路由（公开设置 / 标杆列表 / 对比 / 复制测算） ==========
// 对应 docs/仓位对比功能_开发文档.md 8.4 与 docs/后台功能权限研发方案_20261129.md §9.2：
//   PUT   /api/accounts/:name/position-visibility   更新当前账户公开状态（公开/半公开需 benchmark.publish + 本人归属；撤回 private 仅需本人归属）
//   GET   /api/position-comparisons/visibility      本人读取自己账户的公开状态
//   GET   /api/position-comparisons/benchmarks      标杆账户列表（需 benchmark.view）
//   POST  /api/position-comparisons/compare         获取对比结果（需 benchmark.view）
//   POST  /api/position-comparisons/replicate       复制测算（需 benchmark.view）
// 2026-11-30 二期：
//   - 发布与撤权在同一用户行锁上串行，提交前在事务内复核有效 benchmark.publish 权限，防止过期发布请求把标杆重新公开
//   - 列表、对比与复制测算实时复核发布者 active 状态 + benchmark.publish 权限 + 公开状态，返回前再复核查看者 benchmark.view
//   - 所有仓位对比与公开状态响应均发送 Cache-Control: private, no-store
const express = require('express');
const router = express.Router();
const asyncHandler = require('../middleware/async');
const { requireLogin, assertOwnership, requirePermission, setPrivateNoStore } = require('../middleware/auth');
const rateLimit = require('../middleware/rateLimit');
const { pool, auditEvent } = require('../db');
const accessControl = require('../services/accessControl');
const accessControlRepo = require('../repositories/accessControlRepository');
const txControl = require('../repositories/transactionControl');
const positionComparisonRepository = require('../repositories/positionComparisonRepository');
const { isValidAccountName } = require('../middleware/validate');
const { fetchTencentQuotes } = require('../services/tencentQuote');
const { getCurrentFxRate } = require('../jobs/hkRate');
const {
  listBenchmarks, loadEffectivePositions, loadAccountCash, estimatePositions,
  missingQuotePositions, groupByField, similarity, compareSecurities, sanitizeSemiPublic,
} = require('../services/positionComparison');
const { getHkLotRulesByInstrumentIds, getATradeRule } = require('../services/tradeLot');
const { replicatePositions } = require('../services/positionReplication');

const VALID_VISIBILITY = ['public', 'semi_public', 'private'];

function denyPermission(res, permission) {
  return res.status(403).json({
    error: '无权限：需要 ' + permission + ' 权限',
    permission: permission,
    denied: 'permission',
  });
}

// ========== 更新当前账户公开状态（公开/半公开需 benchmark.publish；主动撤回 private 仅需本人归属） ==========
router.put('/accounts/:name/position-visibility', requireLogin, asyncHandler(assertOwnership), asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  const name = req.params.name;
  const username = req.session.user;
  const { visibility } = req.body || {};
  if (!VALID_VISIBILITY.includes(visibility)) {
    await auditEvent({ actor: username, action: 'benchmark_publish', target: name, result: 'failure', requestId: req.id, detail: '公开状态不合法' });
    return res.status(400).json({ error: '公开状态不合法' });
  }

  const needsPublish = visibility !== 'private';
  if (needsPublish && !accessControl.hasPermission(req.authUser, 'benchmark.publish')) {
    await auditEvent({ actor: username, action: 'benchmark_publish', target: name, result: 'failure', requestId: req.id, detail: '缺少 benchmark.publish 权限' });
    return denyPermission(res, 'benchmark.publish');
  }

  // 发布与撤权在同一用户行锁上串行，提交前在事务内复核最新账号状态与 benchmark.publish 权限，
  // 防止并发撤权时过期发布请求把标杆重新设为公开。
  const client = await pool.connect();
  try {
    await txControl.begin(client);
    const lockedUser = await accessControlRepo.lockUserRow(client, username);
    if (!lockedUser || lockedUser.status !== 'active') {
      await txControl.rollback(client);
      return res.status(403).json({ error: '该账号已被禁用或不存在' });
    }
    if (needsPublish) {
      const freshAccess = await accessControl.loadSubjectAccess(username, client);
      if ((freshAccess.permissions || []).indexOf('benchmark.publish') < 0) {
        await txControl.rollback(client);
        await auditEvent({ actor: username, action: 'benchmark_publish', target: name, result: 'failure', requestId: req.id, detail: '提交复核时已失去 benchmark.publish 权限' });
        return denyPermission(res, 'benchmark.publish');
      }
    }
    const rows = await positionComparisonRepository.setVisibility({ visibility, username, accountName: name }, client);
    if (rows.length === 0) {
      await txControl.rollback(client);
      await auditEvent({ actor: username, action: 'benchmark_publish', target: name, result: 'failure', requestId: req.id, detail: '账户不存在' });
      return res.status(404).json({ error: '账户不存在' });
    }
    await txControl.commit(client);
  } catch (e) {
    await txControl.rollback(client).catch(() => {});
    throw e;
  } finally {
    client.release();
  }

  await auditEvent({ actor: username, action: 'benchmark_publish', target: name, result: 'success', requestId: req.id, detail: '设为' + visibility, metadata: { visibility: visibility } });
  res.json({ ok: true, visibility });
}));

// ========== 读取当前账户公开状态（本人可读，不要求 benchmark.publish 或 benchmark.view） ==========
router.get('/position-comparisons/visibility', requireLogin, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  const accountName = req.query.account || '';
  if (!accountName) return res.json({ visibility: 'private' });
  const visibilityRow = await positionComparisonRepository.readVisibility({ username: req.session.user, accountName });
  res.json({ visibility: visibilityRow ? visibilityRow.position_visibility : 'private' });
}));

// ========== 标杆账户列表（需 benchmark.view） ==========
router.get('/position-comparisons/benchmarks', requireLogin, requirePermission('benchmark.view'), asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  const benchmarks = await listBenchmarks(req.session.user);
  res.json(benchmarks);
}));

// ========== 持仓页只读查看单个标杆持仓（#190；需 benchmark.view；脱敏标杆物理删金额/数量字段） ==========
router.get('/position-comparisons/benchmarks/:accountId/positions', requireLogin, requirePermission('benchmark.view'), asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  const benchmarkAccountId = String(req.params.accountId || '').trim();
  if (!benchmarkAccountId || benchmarkAccountId.length > 128) {
    return res.status(400).json({ error: '无效的标杆账户编号' });
  }
  const benchRow = await requireBenchmarkOpen(benchmarkAccountId);
  if (!benchRow) return res.status(404).json({ error: '该标杆账户未公开或已停止分享' });

  const hkRate = await getCurrentFxRate().catch(() => null);
  const side = await buildSide(benchRow.username, benchRow.account_name, benchRow.position_visibility, null, hkRate);

  // 返回前二次复核查看者与标杆状态（与 /compare 保持同等实时隔离边界）
  if (!(await viewerStillCanCompare(req.session.user))) {
    return denyPermission(res, 'benchmark.view');
  }
  const latestBench = await requireBenchmarkOpen(benchmarkAccountId);
  if (!latestBench) return res.status(404).json({ error: '该标杆账户已取消公开' });

  const effectiveVisibility = latestBench.position_visibility;
  const isSemi = effectiveVisibility === 'semi_public';
  const totalAsset = Number(side.totalAsset) || 0;
  const displayName = (benchRow.nickname ? `${benchRow.nickname} · ` : '') + benchRow.account_name;

  const positions = (side.positions || [])
    .filter(p => Number(p.quantity) > 0 && p.marketValue != null)
    .map(p => {
      const ratio = totalAsset > 0 ? p.marketValue / totalAsset : 0;
      const base = {
        code: p.code,
        name: p.name,
        type: p.type || '',
        market: p.market || '',
        subtype: p.subtype || '',
        price: p.price,
        change: p.change,
        quoteTime: p.quoteTime || null,
        ratio,
      };
      if (!isSemi) {
        base.quantity = p.quantity;
        base.marketValue = p.marketValue;
      }
      return base;
    })
    .sort((a, b) => b.ratio - a.ratio);

  const payload = {
    accountId: benchmarkAccountId,
    displayName,
    visibility: effectiveVisibility,
    updatedAt: holdingsUpdatedAt(latestBench),
    valuationTime: new Date().toISOString(),
    hkRate: side.hkRate,
    cashRatio: side.cashRatio,
    missingQuotes: missingQuotePositions(side.positions),
    positions,
  };
  if (!isSemi) {
    payload.totalAsset = side.totalAsset;
    payload.cash = side.cash;
  }
  res.json(payload);
}));

// ========== 对比（6 节；需 benchmark.view） ==========
const compareLimiter = rateLimit({ prefix: 'poscmp', windowMs: 10 * 1000, max: 10, message: '请求过于频繁，请稍后再试' });

// 校验标杆账户仍公开且发布者仍有效并具备 benchmark.publish 权限
async function requireBenchmarkOpen(accountId) {
  const row = await positionComparisonRepository.readAccountById({ accountId });
  if (!row) return null;
  if (row.position_visibility === 'private') return null;
  if (row.owner_status && row.owner_status !== 'active') return null;
  if (!row.owner_can_publish) return null;
  return row;
}

// 返回前复核查看者仍具备 benchmark.view 权限
async function viewerStillCanCompare(username) {
  const access = await accessControl.loadSubjectAccess(username);
  return (access.permissions || []).indexOf('benchmark.view') >= 0;
}

async function requireMyAccount(username, accountName) {
  return positionComparisonRepository.readMyAccount({ username, accountName });
}

function holdingsUpdatedAt(row) {
  return row.data_updated_at || row.updated_at || null;
}

async function buildSide(username, accountName, visibility, quotes, hkRate) {
  const [positions, cashInfo] = await Promise.all([
    loadEffectivePositions(username, accountName),
    loadAccountCash(username, accountName),
  ]);
  const estimate = await estimatePositions(positions, cashInfo, quotes, hkRate);
  return {
    accountName,
    visibility,
    positions: estimate.positions,
    cash: estimate.cash,
    cashRatio: estimate.cashRatio,
    totalAsset: estimate.totalAsset,
    hkRate: estimate.hkRate,
    missingQuotes: missingQuotePositions(positions, estimate),
  };
}

async function prepareUnifiedEstimation(myUsername, myAccountName, benchRow) {
  const [myPositions, benchPositions, myCash, benchCash, liveRate] = await Promise.all([
    loadEffectivePositions(myUsername, myAccountName),
    loadEffectivePositions(benchRow.username, benchRow.account_name),
    loadAccountCash(myUsername, myAccountName),
    loadAccountCash(benchRow.username, benchRow.account_name),
    getCurrentFxRate(),
  ]);
  const codes = [...new Set([...myPositions, ...benchPositions].map(p => String(p.code || '').trim()).filter(Boolean))];
  const quotes = codes.length ? await fetchTencentQuotes(codes) : new Map();
  let hkRate, hkRateTime;
  if (liveRate != null && liveRate > 0) {
    hkRate = liveRate;
    hkRateTime = benchCash.hkRateUpdatedAt || myCash.hkRateUpdatedAt || null;
  } else {
    hkRate = (benchCash.hkRate > 0 ? benchCash.hkRate : (myCash.hkRate > 0 ? myCash.hkRate : 0.868));
    hkRateTime = benchCash.hkRateUpdatedAt || myCash.hkRateUpdatedAt || null;
  }
  return { quotes, hkRate, hkRateTime };
}

function mergeGroups(my, bench) {
  const keys = new Set([...my.map(g => g.name), ...bench.map(g => g.name)]);
  return [...keys].map(name => ({
    name,
    myRatio: (my.find(g => g.name === name) || {}).ratio || 0,
    benchmarkRatio: (bench.find(g => g.name === name) || {}).ratio || 0,
    diff: ((my.find(g => g.name === name) || {}).ratio || 0) - ((bench.find(g => g.name === name) || {}).ratio || 0),
  })).sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff));
}

router.post('/position-comparisons/compare', requireLogin, requirePermission('benchmark.view'), compareLimiter, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  const { myAccountName, benchmarkAccountId } = req.body || {};
  if (!myAccountName || !benchmarkAccountId) return res.status(400).json({ error: '缺少参数' });
  if (!isValidAccountName(myAccountName)) return res.status(400).json({ error: '账户名不合法' });
  const myRow = await requireMyAccount(req.session.user, myAccountName);
  if (!myRow) return res.status(404).json({ error: '我的账户不存在' });
  const benchRow = await requireBenchmarkOpen(benchmarkAccountId);
  if (!benchRow) return res.status(404).json({ error: '该仓位已取消公开' });

  const uni = await prepareUnifiedEstimation(req.session.user, myAccountName, benchRow);
  const [mySide, benchSide] = await Promise.all([
    buildSide(req.session.user, myAccountName, 'private', uni.quotes, uni.hkRate),
    buildSide(benchRow.username, benchRow.account_name, benchRow.position_visibility, uni.quotes, uni.hkRate),
  ]);

  if (!mySide.positions.length && !mySide.cash && !benchSide.positions.length && !benchSide.cash) {
    if (!(await viewerStillCanCompare(req.session.user))) return denyPermission(res, 'benchmark.view');
    return res.json({ empty: true, message: '双方都没有可对比的资产' });
  }

  const securities = compareSecurities(mySide, benchSide);
  const typeGroups = {
    my: groupByField(mySide, 'type', '现金'),
    benchmark: groupByField(benchSide, 'type', '现金'),
  };
  const subtypeGroups = {
    my: groupByField(mySide, 'subtype', '现金'),
    benchmark: groupByField(benchSide, 'subtype', '现金'),
  };
  const mergedType = mergeGroups(typeGroups.my, typeGroups.benchmark);
  const mergedSubtype = mergeGroups(subtypeGroups.my, subtypeGroups.benchmark);

  const quoteTimes = [...mySide.positions, ...benchSide.positions].map(p => p.quoteTime).filter(Boolean);
  const valuationTime = quoteTimes.length ? quoteTimes.sort().pop() : null;

  const overview = {
    similarity: similarity(mySide, benchSide),
    commonCount: securities.filter(s => s.status === 'both').length,
    mineMissingCount: securities.filter(s => s.status === 'benchmark_only').length,
    mineOnlyCount: securities.filter(s => s.status === 'mine_only').length,
    maxTypeDiff: Math.max(...mergedType.map(g => Math.abs(g.diff)), 0),
    maxSubtypeDiff: Math.max(...mergedSubtype.map(g => Math.abs(g.diff)), 0),
    myUpdatedAt: holdingsUpdatedAt(myRow),
    benchmarkUpdatedAt: holdingsUpdatedAt(benchRow),
    valuationTime,
    hkRate: uni.hkRate,
    hkRateTime: uni.hkRateTime || null,
  };

  const comparison = {
    myAccount: { accountName: mySide.accountName, visibility: 'private', totalAsset: mySide.totalAsset, cash: mySide.cash, missingQuotes: mySide.missingQuotes },
    benchmarkAccount: { accountId: benchRow.id, accountName: benchSide.accountName, visibility: benchSide.visibility, totalAsset: benchSide.totalAsset, cash: benchSide.cash, missingQuotes: benchSide.missingQuotes },
    overview,
    securities,
    typeGroups: mergedType,
    subtypeGroups: mergedSubtype,
  };

  // 返回前再次校验查看者权限与标杆状态
  const [stillAllowed, finalCheck] = await Promise.all([
    viewerStillCanCompare(req.session.user),
    requireBenchmarkOpen(benchmarkAccountId),
  ]);
  if (!stillAllowed) return denyPermission(res, 'benchmark.view');
  if (!finalCheck) return res.status(404).json({ error: '该仓位已取消公开' });
  const effectiveVisibility = finalCheck.position_visibility;
  comparison.benchmarkAccount.visibility = effectiveVisibility;
  comparison.overview.benchmarkUpdatedAt = holdingsUpdatedAt(finalCheck);
  const result = effectiveVisibility === 'semi_public' ? sanitizeSemiPublic(comparison) : comparison;
  res.json(result);
}));

// ========== 复制测算（7 节；需 benchmark.view） ==========
router.post('/position-comparisons/replicate', requireLogin, requirePermission('benchmark.view'), compareLimiter, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  const { myAccountName, benchmarkAccountId, availableCash } = req.body || {};
  if (!myAccountName || !benchmarkAccountId) return res.status(400).json({ error: '缺少参数' });
  if (!isValidAccountName(myAccountName)) return res.status(400).json({ error: '账户名不合法' });
  const cash = Number(availableCash);
  if (!Number.isFinite(cash) || cash <= 0) return res.status(400).json({ error: '可用资金必须是大于 0 的数字' });
  if (cash > 1000000000) return res.status(400).json({ error: '可用资金超出合理上限' });

  const myRow = await requireMyAccount(req.session.user, myAccountName);
  if (!myRow) return res.status(404).json({ error: '我的账户不存在' });
  const benchRow = await requireBenchmarkOpen(benchmarkAccountId);
  if (!benchRow) return res.status(404).json({ error: '该仓位已取消公开' });

  const uni = await prepareUnifiedEstimation(req.session.user, myAccountName, benchRow);
  const [mySide, benchSide] = await Promise.all([
    buildSide(req.session.user, myAccountName, 'private', uni.quotes, uni.hkRate),
    buildSide(benchRow.username, benchRow.account_name, benchRow.position_visibility, uni.quotes, uni.hkRate),
  ]);

  const lotRules = new Map();
  const hkInstrumentIds = new Map();
  for (const p of benchSide.positions) {
    const plain = String(p.code).replace(/\D/g, '');
    if (plain.length === 6) lotRules.set(p.code, getATradeRule(p.code));
    else if (plain.length === 5) hkInstrumentIds.set(p.code, p.instrument_id);
  }
  const hkLots = await getHkLotRulesByInstrumentIds(hkInstrumentIds);
  for (const [code, rule] of hkLots) lotRules.set(code, { market: 'HK', buy_lot_size_shares: rule.buy_lot_size_shares });

  const prices = new Map();
  for (const p of benchSide.positions) prices.set(p.code, p.price);

  const result = replicatePositions(mySide, benchSide, cash, lotRules, prices, uni.hkRate);

  const tradeRuleSources = [];
  for (const [code, rule] of lotRules) {
    if (rule.market === 'HK') {
      const hkRule = hkLots.get(code);
      tradeRuleSources.push({
        code,
        source: 'tushare:hk_basic',
        lotSize: rule.buy_lot_size_shares,
        sourceUpdatedAt: hkRule ? hkRule.source_updated_at : null,
        validFrom: hkRule ? hkRule.valid_from : null,
        cached: hkRule ? !!hkRule.cached : false,
      });
    } else {
      tradeRuleSources.push({ code, source: 'market_rule', lotSize: rule.minLot, cached: true });
    }
  }

  const response = {
    benchmarkVisibility: benchSide.visibility,
    availableCash: cash,
    hkRate: uni.hkRate,
    hkRateTime: uni.hkRateTime || null,
    valuationTime: [...mySide.positions, ...benchSide.positions].map(p => p.quoteTime).filter(Boolean).sort().pop() || null,
    tradeRuleSources,
    items: result.items,
    summary: result.summary,
  };
  const [stillAllowed, finalCheck] = await Promise.all([
    viewerStillCanCompare(req.session.user),
    requireBenchmarkOpen(benchmarkAccountId),
  ]);
  if (!stillAllowed) return denyPermission(res, 'benchmark.view');
  if (!finalCheck) return res.status(404).json({ error: '该仓位已取消公开' });
  response.benchmarkVisibility = finalCheck.position_visibility;
  res.json(response);
}));

module.exports = router;

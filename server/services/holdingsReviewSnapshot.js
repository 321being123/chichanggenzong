// 社群会员持仓分析：整体持仓合并、多币种计价与匿名快照服务（2026-12-04，方案 §12.3）
// 职责：沿用仓位对比证券身份口径（市场+标准化代码，缺代码以 instrument_id 兜底），
// 分别校验已落库价格与对应币种汇率（港股汇率绝不套用美股），生成会员确认预览与处理人匿名快照。
// 0 SQL（全部读写走 holdingsReviewRepository 与 accountCash）。
const crypto = require('crypto');
const repo = require('../repositories/holdingsReviewRepository');
const { loadCashState } = require('./accountCash');
const { normalizeSecCode, secKey } = require('./positionComparison');

function createError(status, message, extra) {
  const err = new Error(message);
  err.status = status;
  if (extra) Object.assign(err, extra);
  return err;
}

function roundRatio(v) {
  if (v == null || !Number.isFinite(v)) return null;
  return Math.round(v * 1000000) / 1000000;
}

function roundMoney(v) {
  if (v == null || !Number.isFinite(v)) return null;
  return Math.round(v * 100) / 100;
}

function roundQty(v) {
  if (v == null || !Number.isFinite(v)) return null;
  return Math.round(v * 10000) / 10000;
}

function cleanStockNote(raw) {
  return String(raw == null ? '' : raw).normalize('NFC').trim().slice(0, 500);
}

// 识别市场与币种：严禁将港股分支套用到美股或其他外币
function detectMarketAndCurrency(pos) {
  const rawCode = String(pos.code || '').trim().toUpperCase();
  const subtype = String(pos.subtype || '').trim();
  const marketCol = String(pos.market || '').trim();
  const type = String(pos.type || '').trim();
  const norm = normalizeSecCode(rawCode);

  if (norm.endsWith('.SH') || norm.endsWith('.SZ') || norm.endsWith('.BJ')) {
    return { market: 'CN', currency: 'CNY', normalizedCode: norm };
  }
  if (norm.endsWith('.HK') || marketCol === '港股' || subtype === '港股') {
    return { market: 'HK', currency: 'HKD', normalizedCode: norm || rawCode };
  }
  if (rawCode.endsWith('.US') || marketCol === '美股' || subtype === '美股' || /^[A-Z]{1,6}(\.[A-Z])?$/.test(rawCode)) {
    const usCode = rawCode.endsWith('.US') ? rawCode : (rawCode ? rawCode + '.US' : '');
    return { market: 'US', currency: 'USD', normalizedCode: usCode };
  }
  if (/美元|USD/i.test(subtype + ' ' + type)) {
    return { market: 'OTHER', currency: 'USD', normalizedCode: rawCode };
  }
  if (/欧元|EUR/i.test(subtype + ' ' + type)) {
    return { market: 'OTHER', currency: 'EUR', normalizedCode: rawCode };
  }
  if (/日元|JPY/i.test(subtype + ' ' + type)) {
    return { market: 'OTHER', currency: 'JPY', normalizedCode: rawCode };
  }
  // 缺代码但有 instrument_id 等兜底：默认人民币除非明确标外币
  return { market: 'CN', currency: 'CNY', normalizedCode: norm || rawCode };
}

// 计算持仓与现金基准版本（故意不包含实时行情跳动，仅随账户选择、持仓数量/标的或现金基准变化而改变）
function computeHoldingsVersion(selectedAccounts, positions, cashByAccount) {
  const acctSorted = selectedAccounts.slice().sort();
  const posCanonical = positions
    .map(function (p) {
      return {
        a: p.account_name,
        c: String(p.code || '').trim().toUpperCase(),
        i: p.instrument_id ? String(p.instrument_id) : '',
        q: Math.round(Number(p.quantity || 0) * 10000) / 10000,
        t: String(p.type || ''),
        s: String(p.subtype || ''),
      };
    })
    .sort(function (x, y) {
      return (x.a + '|' + x.c + '|' + x.i).localeCompare(y.a + '|' + y.c + '|' + y.i);
    });
  const cashCanonical = acctSorted.map(function (name) {
    const c = cashByAccount.get(name) || { cash: 0, cashConfirmed: 0 };
    return {
      a: name,
      v: Math.round(Number(c.cash || 0) * 100) / 100,
      cf: Math.round(Number(c.cashConfirmed || 0) * 100) / 100,
    };
  });
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ accounts: acctSorted, positions: posCanonical, cash: cashCanonical }))
    .digest('hex')
    .slice(0, 32);
}

async function buildPortfolioPreview(options, executor) {
  const opts = options || {};
  const username = String(opts.username || '').trim();
  if (!username) throw createError(401, '未登录');

  const allAccounts = await repo.selectUserAccountsWithMeta(username, executor);
  if (!allAccounts.length) {
    throw createError(400, '当前账号名下暂无持仓账户，无法发起持仓分析');
  }

  const allAccountNames = allAccounts.map(function (a) { return a.account_name; });
  const accountSet = new Set(allAccountNames);

  let selectedAccounts;
  if (Array.isArray(opts.selectedAccounts)) {
    const deduped = Array.from(new Set(opts.selectedAccounts.map(function (s) { return String(s || '').trim(); }).filter(Boolean)));
    if (!deduped.length) {
      throw createError(400, '请至少选择一个本人持仓账户');
    }
    const invalid = deduped.filter(function (name) { return !accountSet.has(name); });
    if (invalid.length) {
      throw createError(403, '所选账户不属于当前登录账号：' + invalid.join('、'));
    }
    selectedAccounts = deduped;
  } else {
    selectedAccounts = allAccountNames.slice();
  }

  const excludedAccounts = allAccountNames.filter(function (n) { return selectedAccounts.indexOf(n) < 0; });
  const anonAccountLabelMap = new Map();
  selectedAccounts.forEach(function (name, idx) {
    anonAccountLabelMap.set(name, '账户' + (idx + 1));
  });

  const positions = await repo.selectPositionsForAccounts(username, selectedAccounts, executor);
  const cashByAccount = new Map();
  let totalCash = 0;
  let cashDataIncomplete = false;
  for (let i = 0; i < selectedAccounts.length; i++) {
    const acctName = selectedAccounts[i];
    const cashState = await loadCashState(username, acctName);
    const val = Number(cashState && Number.isFinite(cashState.value) ? cashState.value : 0);
    cashByAccount.set(acctName, {
      cash: val,
      cashConfirmed: Number(cashState && Number.isFinite(cashState.cashConfirmed) ? cashState.cashConfirmed : 0),
      incomplete: Boolean(cashState && cashState.incomplete),
    });
    totalCash += val;
    if (cashState && cashState.incomplete) cashDataIncomplete = true;
  }

  const holdingsVersion = computeHoldingsVersion(selectedAccounts, positions, cashByAccount);
  const valuationAt = new Date().toISOString();

  // 读取已落库的收盘价和汇率（纯读库）
  const rawCodes = Array.from(new Set(positions.map(function (p) { return String(p.code || '').trim(); }).filter(Boolean)));
  const dailyPriceRows = await repo.selectLatestDailyPricesForAccounts(username, selectedAccounts, rawCodes, executor);
  const dailyPriceMap = new Map();
  dailyPriceRows.forEach(function (r) {
    dailyPriceMap.set(String(r.code || '').trim(), { price: Number(r.price), priceDate: r.price_date || '' });
  });

  const neededCurrencies = new Set();
  positions.forEach(function (p) {
    const mc = detectMarketAndCurrency(p);
    if (mc.currency && mc.currency !== 'CNY') neededCurrencies.add(mc.currency);
  });
  const fxRows = await repo.selectLatestFxRatesToCny(Array.from(neededCurrencies), executor);
  const fxMap = new Map();
  fxRows.forEach(function (r) {
    fxMap.set(String(r.base_currency || '').trim().toUpperCase(), {
      rate: Number(r.rate),
      rateDate: r.rate_date || '',
    });
  });

  // 合并同一证券（市场+标准化代码优先，缺代码以 instrument_id 兜底）
  const merged = new Map();
  positions.forEach(function (p) {
    const mc = detectMarketAndCurrency(p);
    const key = secKey({ code: mc.normalizedCode || p.code, instrument_id: p.instrument_id }) || ('RAW:' + String(p.id));
    const dp = dailyPriceMap.get(String(p.code || '').trim());
    const dbPrice = (dp && dp.price > 0) ? dp.price : (Number(p.price) > 0 ? Number(p.price) : null);
    const quoteTime = (dp && dp.price > 0) ? dp.priceDate : null;

    let fxRate = null;
    let fxDate = null;
    let missingReason = '';
    let valuationStatus = 'ok';

    if (mc.currency === 'CNY') {
      fxRate = 1;
    } else {
      const fx = fxMap.get(mc.currency);
      if (fx && fx.rate > 0) {
        fxRate = fx.rate;
        fxDate = fx.rateDate;
      } else {
        valuationStatus = 'missing_fx';
        missingReason = '缺少已落库的 ' + mc.currency + '/CNY 汇率';
      }
    }

    if (dbPrice == null || !(dbPrice > 0)) {
      valuationStatus = valuationStatus === 'missing_fx' ? 'missing_price_and_fx' : 'missing_price';
      missingReason = missingReason ? (missingReason + '；缺少已落库有效价格') : '缺少已落库有效价格';
    }

    const qty = Number(p.quantity || 0);
    const mv = (valuationStatus === 'ok') ? (dbPrice * qty * fxRate) : null;
    const realAcct = String(p.account_name || '').trim() || '默认账户';
    const anonAcct = anonAccountLabelMap.get(p.account_name) || '账户';
    const posNote = cleanStockNote(p.note);

    if (!merged.has(key)) {
      merged.set(key, {
        secKey: key,
        code: mc.normalizedCode || String(p.code || '').trim(),
        name: String(p.name || p.code || '').trim(),
        assetType: String(p.type || '未分类').trim() || '未分类',
        subtype: String(p.subtype || '').trim(),
        market: mc.market,
        currency: mc.currency,
        instrumentId: p.instrument_id ? String(p.instrument_id) : null,
        quantity: qty,
        price: dbPrice,
        fxRate: fxRate,
        marketValueCny: mv,
        valuationStatus: valuationStatus,
        missingReason: missingReason,
        quoteTime: quoteTime,
        fxDate: fxDate,
        accounts: [realAcct],
        anonymousAccounts: [anonAcct],
        defaultNotes: posNote ? [posNote] : [],
      });
    } else {
      const prev = merged.get(key);
      if (prev.accounts.indexOf(realAcct) < 0) prev.accounts.push(realAcct);
      if (prev.anonymousAccounts.indexOf(anonAcct) < 0) prev.anonymousAccounts.push(anonAcct);
      if (posNote && prev.defaultNotes.indexOf(posNote) < 0) prev.defaultNotes.push(posNote);
      prev.quantity += qty;
      if (prev.price == null && dbPrice != null) prev.price = dbPrice;
      if (prev.fxRate == null && fxRate != null) prev.fxRate = fxRate;
      if (mv != null && prev.valuationStatus === 'ok') {
        prev.marketValueCny += mv;
      } else if (valuationStatus !== 'ok') {
        prev.valuationStatus = valuationStatus;
        prev.marketValueCny = null;
        prev.missingReason = missingReason;
      }
      if (!prev.instrumentId && p.instrument_id) prev.instrumentId = String(p.instrument_id);
      if (!prev.quoteTime && quoteTime) prev.quoteTime = quoteTime;
    }
  });

  const mergedList = Array.from(merged.values());
  const valuableHoldings = mergedList.filter(function (h) { return h.valuationStatus === 'ok' && h.marketValueCny != null; });
  const incompleteHoldings = mergedList.filter(function (h) { return h.valuationStatus !== 'ok'; });

  const totalSecuritiesMv = valuableHoldings.reduce(function (s, h) { return s + h.marketValueCny; }, 0);
  const totalValuableNetAsset = totalSecuritiesMv + totalCash;

  const isEmpty = mergedList.length === 0;
  const hasPositiveDenominator = totalValuableNetAsset > 0 && valuableHoldings.length > 0;
  const canSubmit = !isEmpty && hasPositiveDenominator;
  let blockReason = '';
  if (isEmpty) blockReason = '所选账户当前为空仓，无法提交持仓分析';
  else if (!hasPositiveDenominator) blockReason = '所选组合可核定净资产非正或缺少有效计价持仓，暂不可提交';

  const valuationIncomplete = incompleteHoldings.length > 0 || cashDataIncomplete;
  const ratioBaseLabel = valuationIncomplete ? '占已计价组合比例' : '占组合净资产比例';
  const isLeveraged = totalCash < 0;

  const cashRatio = hasPositiveDenominator ? roundRatio(totalCash / totalValuableNetAsset) : null;
  const totalSecuritiesRatio = hasPositiveDenominator ? roundRatio(totalSecuritiesMv / totalValuableNetAsset) : null;

  const customStockNotes = (opts.stockNotes && typeof opts.stockNotes === 'object') ? opts.stockNotes : null;

  // 生成处理人可见的真实持仓明细（#202 展示真实账户/股数/现价/市值/单股备注；按用户要求不包含成本与浮盈亏）
  const snapshotHoldings = mergedList
    .map(function (h) {
      const ratio = (h.valuationStatus === 'ok' && hasPositiveDenominator)
        ? roundRatio(h.marketValueCny / totalValuableNetAsset)
        : null;
      const defaultNote = cleanStockNote(h.defaultNotes.join('；'));
      const hasCustom = customStockNotes && Object.prototype.hasOwnProperty.call(customStockNotes, h.secKey);
      const memberNote = hasCustom ? cleanStockNote(customStockNotes[h.secKey]) : defaultNote;
      return {
        secKey: h.secKey,
        code: h.code,
        name: h.name,
        assetType: h.assetType,
        subtype: h.subtype,
        market: h.market,
        currency: h.currency,
        instrumentId: h.instrumentId,
        accounts: h.accounts,
        quantity: roundQty(h.quantity),
        price: h.price != null ? Number(h.price) : null,
        fxRate: h.fxRate != null ? Number(h.fxRate) : null,
        marketValueCny: h.marketValueCny != null ? roundMoney(h.marketValueCny) : null,
        ratio: ratio,
        valuationStatus: h.valuationStatus,
        missingReason: h.missingReason,
        quoteTime: h.quoteTime,
        fxDate: h.fxDate,
        memberNote: memberNote,
      };
    })
    .sort(function (a, b) {
      const ra = a.ratio == null ? -1 : a.ratio;
      const rb = b.ratio == null ? -1 : b.ratio;
      if (rb !== ra) return rb - ra;
      return String(a.code).localeCompare(String(b.code));
    });

  // 集中度与资产分类分布（辅助处理人写作）
  const valuedRatios = snapshotHoldings.filter(function (h) { return h.ratio != null; }).map(function (h) { return h.ratio; });
  const sumTop = function (n) {
    return roundRatio(valuedRatios.slice(0, n).reduce(function (s, v) { return s + v; }, 0));
  };
  const assetDistMap = new Map();
  snapshotHoldings.forEach(function (h) {
    if (h.ratio == null) return;
    assetDistMap.set(h.assetType, (assetDistMap.get(h.assetType) || 0) + h.ratio);
  });
  if (cashRatio != null) {
    assetDistMap.set('现金', (assetDistMap.get('现金') || 0) + cashRatio);
  }
  const assetTypeDistribution = Array.from(assetDistMap.entries())
    .map(function (entry) { return { name: entry[0], ratio: roundRatio(entry[1]) }; })
    .sort(function (a, b) { return (b.ratio || 0) - (a.ratio || 0); });

  const snapshotPayload = {
    schemaVersion: 2,
    selectedAccounts: selectedAccounts,
    selectedAccountsCount: selectedAccounts.length,
    excludedAccountsCount: excludedAccounts.length,
    hasExcludedAccounts: excludedAccounts.length > 0,
    scopeNotice: excludedAccounts.length > 0
      ? '本次分析排除了 ' + excludedAccounts.length + ' 个账户，分析结论仅覆盖已纳入的 ' + selectedAccounts.length + ' 个账户组合。'
      : '本次分析已纳入名下全部 ' + selectedAccounts.length + ' 个持仓账户。',
    valuationAt: valuationAt,
    baseCurrency: 'CNY',
    valuationIncomplete: valuationIncomplete,
    ratioBaseLabel: ratioBaseLabel,
    isLeveraged: isLeveraged,
    leverageNotice: isLeveraged ? '当前组合包含融资负现金（证券合计占比可超过 100%），请注意杠杆风险。' : '',
    totalCashCny: roundMoney(totalCash),
    totalSecuritiesMvCny: roundMoney(totalSecuritiesMv),
    totalNetAssetCny: roundMoney(totalValuableNetAsset),
    cashRatio: cashRatio,
    totalSecuritiesRatio: totalSecuritiesRatio,
    holdingsCount: snapshotHoldings.length,
    missingValuationCount: incompleteHoldings.length,
    concentration: {
      top1: sumTop(1),
      top3: sumTop(3),
      top5: sumTop(5),
    },
    assetTypeDistribution: assetTypeDistribution,
    holdings: snapshotHoldings,
  };

  const memberScopePayload = {
    selectedAccounts: selectedAccounts,
    excludedAccounts: excludedAccounts,
    allAccounts: allAccountNames,
    holdingsVersion: holdingsVersion,
  };

  return {
    canSubmit: canSubmit,
    blockReason: blockReason,
    holdingsVersion: holdingsVersion,
    snapshotPayload: snapshotPayload,
    memberScopePayload: memberScopePayload,
  };
}

module.exports = {
  detectMarketAndCurrency,
  buildPortfolioPreview,
};

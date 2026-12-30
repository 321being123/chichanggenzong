const { loadCashState } = require('./accountCash');
// ===================== 账户账本服务（统一交易事务） =====================
// 持仓管理架构与交易数据整改方案（2026-08-03）阶段二：
// 交易、持仓、现金的关联修改必须在服务端同一事务完成；前端不再自行实现持仓/现金计算规则。
//
// 职责：
//  1. applyTrade   —— 新增/修改交易：校验 → 可卖数量校验 → 写交易 → 重算持仓数量与移动加权成本 → 重算现金 → 标记净值重算
//  2. deleteTrade  —— 删除交易：从该交易日起重放该证券持仓与账户现金（无后续交易时可反向撤销）
//  3. clearTrades  —— 清空交易：仅清空交易流水（持仓/现金按当前持仓快照保留，历史净值由用户另行处理）
//
// 关键设计（方案 4.1/4.2）：
//  - positions.price = 当前行情价（只由行情刷新更新）；positions.cost = 移动加权成本（本服务维护）
//  - 交易录入永不修改 positions.price（禁止交易覆盖当前价）
//  - amount 由服务端统一 = price × quantity（与导入值不一致时拒绝）
//  - 卖出校验：不存在持仓或卖出数量 > 持仓数量 → 拒绝
//  - 同日现金流与净值边界：写交易/现金流时记录 nav_cash_cutoff，供前端同日更新净值判断
const { pool } = require('../db/connection');
const { round } = require('../db/util');
const { todayCN, fetchQuotesByCodes } = require('../services/market');
const CoreDate = require('../../public/shared/core-date.js');
const classifyCode = require('../../public/js/code-classify');
const { resolveAmbiguousSecurity, detectCodeNameConflicts, explicitMarketOfHints, isCrossScriptNamePair, loadTrustedCrossScriptAliases, namesCompatible } = require('./securityIdentity');
const txControl = require('../repositories/transactionControl');
const { heldQuantity } = require('../repositories/tradeLedgerRepository.js');
const repository = require('../repositories/tradeLedgerRepository.js');
const navReplayRepository = require('../repositories/navReplayRepository');

// 业务错误（带 status，路由按 400/409 返回）
function bizError(msg, status = 400) {
  return Object.assign(new Error(msg), { status });
}

// 交易日期规范化：date 可为 "YYYY-MM-DD" 或 "YYYY-MM-DD HH:MM(:SS)"；返回 { tradeDate, executedAt }
function splitTradeDateTime(date, createdAt) {
  const d = String(date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}/.test(d)) throw bizError('交易日期格式错误');
  const tradeDate = d.slice(0, 10);
  let executedAt = d.length > 10 ? d : (createdAt || d);
  return { tradeDate, executedAt };
}

// 校验单笔交易字段（与 saveAccountData 的 validate 一致但更严格：amount=price×quantity）
// direction: buy/sell=真实成交；open=期初建仓（等效买入）；adjust=持仓调整（数量可正可负，仅校正数量/成本，无现金变动）
function validateTrade(t) {
  if (!t) throw bizError('交易数据缺失');
  const DIRS = ['buy', 'sell', 'open', 'adjust'];
  if (DIRS.indexOf(t.direction) === -1) throw bizError('交易方向非法');
  const price = Number(t.price);
  const quantity = Number(t.quantity);
  if (t.direction === 'adjust') {
    // 持仓调整：数量 = 调整后目标数量（绝对设置，可为 0=清仓；负数非法）
    if (!isFinite(quantity) || quantity < 0) throw bizError('调整数量不能为负数');
    // 成本价允许零与负（做T摊薄为负属正常，用户 2026-10-26 裁决）；缺失/非法不静默按 0 处理
    if (!isFinite(price)) throw bizError('请填写调整成本价（可为 0 或负数）');
  } else if (t.direction === 'open') {
    // 期初建仓成本价允许零与负；数量仍为正
    if (!isFinite(price)) throw bizError('请填写成本价（可为 0 或负数）');
    if (!isFinite(quantity) || quantity <= 0) throw bizError('交易数量必须为正数');
  } else {
    // buy/sell 真实成交：价格必须为正（负价成交仍被拒）
    if (!isFinite(price) || price <= 0) throw bizError('交易价格必须为正数');
    if (!isFinite(quantity) || quantity <= 0) throw bizError('交易数量必须为正数');
  }
  // amount 服务端统一计算（四舍五入到分）；期初/调整事件不产生现金，不校验金额
  const expectAmount = Math.round(price * quantity * 100) / 100;
  const provided = t.amount == null ? null : Number(t.amount);
  if (t.direction === 'buy' || t.direction === 'sell') {
    if (provided != null && isFinite(provided) && Math.abs(provided - expectAmount) > 0.02) {
      throw bizError('成交金额与 价格×数量 不一致（' + provided + ' ≠ ' + expectAmount + '），请核对后重试');
    }
  }
  // 费用非负（期初/调整事件费用应为 0）
  for (const f of ['commission', 'stamp_tax', 'transfer_fee', 'other_fee']) {
    const v = Number(t[f] || 0);
    if (!isFinite(v) || v < 0) throw bizError('费用不能为负数');
  }
  if (!t.code) throw bizError('证券代码缺失');
  return { price, quantity, amount: expectAmount };
}

// 读取当前持仓数量（按 code 聚合，含多 id 同一 code 的情况）
/* heldQuantity 已迁入 server/repositories/tradeLedgerRepository.js */

// 移动加权成本重算：按时间顺序重放该证券全部事件（buy/open 累加数量与成本；sell/adjust 增减数量）
// 返回 { quantity, cost }（cost=移动加权单位成本；无持仓时 cost 保留最后买入价）
// ⚠️ cost 允许为负数（用户确认 2026-08-03）：反复做 T（高抛低吸摊薄）会把持仓成本摊到负数，
//    这是正常现象，绝不强制 cost>=0（仅 price/amount/费用约束非负）。
// ⚠️ strict 模式下若出现"卖出超过可卖数量"（重放遇历史超卖），抛错——避免超卖被静默截断掩盖账本错误
function effectiveTradeName(name, code) {
  const n = String(name == null ? '' : name).trim();
  const c = String(code == null ? '' : code).trim();
  if (!n || (c && n.toUpperCase() === c.toUpperCase())) return '';
  return n;
}

function marketFamilyOfLabel(label, rawSubtype = '', rawType = '', rawMarket = '') {
  // F-10-A/B：非交易所细类（现金/场外基金）与显式市场短码（HKEX/SEHK/HK/US/NASDAQ/NYSE）
  // 必须优先于 classifyCode 兜底标签（如六位代码默认返回的「深市」），保持与 SQL 市场谓词一致。
  const s = String(rawSubtype || '').trim();
  const sUpper = s.toUpperCase();
  const m = String(rawMarket || '').trim().toUpperCase();
  if (s === '现金' || m === '现金') return 'CASH';
  if (s === '场外基金' || m === '场外基金') return 'OTC_FUND';
  if (['US', 'USA', 'NASDAQ', 'NYSE', 'AMEX', '美股', '美交所'].includes(m) || ['US', 'USA', '美股'].includes(sUpper)) return 'US';
  if (['HK', 'HKEX', 'SEHK', '港股', '港交所', '香港交易所'].includes(m) || ['HK', 'HKEX', 'SEHK', '港股'].includes(sUpper)) return 'HK';
  if (['CN', 'A股', 'A-SHARE', 'ASHARE', 'SH', 'SZ', 'BJ', 'SSE', 'SHSE', 'SZSE', 'BSE', '沪市', '深市', '京市', '上交所', '深交所', '北交所'].includes(m)) return 'CN';
  if (label === '港股') return 'HK';
  if (label === '沪市' || label === '深市' || label === '京市') return 'CN';
  if (label === '美股') return 'US';
  return null;
}

function marketLabelOfFamilyOrRaw(rawMarket, rawSubtype, code) {
  const m = String(rawMarket || '').trim().toUpperCase();
  if (['HK', 'HKEX', 'SEHK', '港股', '港交所', '香港交易所'].includes(m)) return '港股';
  if (['SH', 'SSE', 'SHSE', '沪市', '上交所', 'KCB', '科创板'].includes(m)) return '沪市';
  if (['SZ', 'SZSE', '深市', '深交所'].includes(m)) return '深市';
  if (['BJ', 'BSE', '京市', '北交所'].includes(m)) return '京市';
  if (['US', 'USA', 'NASDAQ', 'NYSE', 'AMEX', '美股', '美交所'].includes(m)) return '美股';
  return classifyCode.normalizeMarketLabel(rawMarket, rawSubtype, code);
}

function exchangeOfMarketLabel(label) {
  if (label === '沪市') return 'sh';
  if (label === '深市') return 'sz';
  if (label === '京市') return 'bj';
  if (label === '港股') return 'hk';
  return null;
}

async function recomputeSecurityWithIds(client, username, accountName, code, strict = false, marketFamily = null) {
  const { rows: trs } = await repository.select_trades([username, accountName, code], client, marketFamily);
  let qty = 0;
  let cost = 0; // 移动加权单位成本（买入/期初参与加权）
  const replayedIds = new Set();
  for (const t of trs) {
    if (t.id != null) replayedIds.add(String(t.id));
    const q = Number(t.quantity) || 0;
    const p = Number(t.price) || 0;
    if (t.direction === 'buy' || t.direction === 'open') {
      const oldTotal = cost * qty;
      const newTotal = oldTotal + p * q;
      qty += q;
      cost = qty > 0 ? newTotal / qty : 0;
    } else if (t.direction === 'adjust') {
      // 持仓调整：quantity = 调整后目标数量（绝对设置）；
      // 成本更新：price 为有限数值即生效（含零与负，做T摊薄；2026-10-26 整改：不再静默忽略零/负成本）；
      // price 缺失（非数值）时保持原单位成本。
      const rawP = Number(t.price);
      const unitCost = Number.isFinite(rawP) ? rawP : (qty > 0 ? cost : 0);
      qty = Math.max(0, q);
      cost = qty > 0 ? unitCost : 0;
    } else {
      // sell：只减数量，单位成本不变（移动加权法）
      if (strict && qty < q) {
        throw bizError('无法安全重放：' + t.date + ' 卖出 ' + q + ' 超过当时可卖 ' + qty + '（历史交易存在缺口或超卖，请用冲正交易处理）');
      }
      qty = Math.max(0, qty - q);
    }
  }
  return { quantity: qty, cost: qty > 0 ? round(cost, 4) : 0, replayedIds };
}

async function recomputeSecurity(client, username, accountName, code, strict = false, marketFamily = null) {
  const res = await recomputeSecurityWithIds(client, username, accountName, code, strict, marketFamily);
  return { quantity: res.quantity, cost: res.cost };
}

// 交易净额（买入减/卖出加，含费用）—— 与 loadAccountData 现金公式一致
// open（期初建仓）/ adjust（持仓调整）不产生现金变动，净额为 0
function tradeNetDelta(t) {
  const NavMath = require('../../public/shared/nav-math');
  const state = NavMath.cashAt({ cashBase:0, trades:[{...t,date:'2000-01-01',trade_date:'2000-01-01'}] },'2000-01-01');
  return state.value;
}

// 重算账户现金 = cash_base + 现金流净额 + 交易净额（与 loadAccountData 一致，写入 accounts.cash_base 之外的派生）
async function recomputeCash(client, username, accountName) {
  const result = await loadCashState(username, accountName, client);
  // 账本与完整/摘要接口共用六位现金结果；两位小数仅用于展示及单笔清算。
  return result.value;
}

// 标记受影响日期之后的净值需要重算 + 同步提升 account_data 版本（P0-1 验收修复）：
// 账本写操作必须在同一事务内提升 account_data 总版本与相关数据集版本，否则旧页面全量保存
// 仍以旧 version 校验通过，删除重建把账本新写入覆盖掉。
// dataset: 'trade' | 'position' | 'cashflow' | 'nav'（决定提升哪个数据集版本）
async function markNavDirty(client, username, accountName, fromDate, dataset) {
  await repository.markAccountDataDirty({ username, accountName, fromDate, today: todayCN(), dataset }, client);
  // 2026-12-28 Item 09：历史日账本变更同步合并最早影响日入持久化重算队列（SQL 全部留在仓储层）
  const dirtyDate = fromDate && /^\d{4}-\d{2}-\d{2}/.test(String(fromDate)) ? String(fromDate).slice(0, 10) : null;
  if (dirtyDate && dirtyDate < todayCN()) {
    await navReplayRepository.enqueueEarliestReplayByAccountName({
      username,
      accountName,
      earliestDate: dirtyDate,
      reason: `ledger_${dataset || 'trade'}`,
    }, client);
  }
}

// 返回服务端最新账户结果（供前端直接刷新内存，方案阶段二第 8 条）
async function loadLedgerResult(username, accountName) {
  const { loadAccountData } = require('../db/accounts');
  return await loadAccountData(username, accountName);
}

// 乐观锁版本校验（2026-08-04 并发验收）：在事务内比较 account_data.version。
// expectedVersion 为空/非法 → 跳过（兼容纯数据层调用/测试）；不一致 → 409 拒绝，防多窗口后写覆盖先写。
// FOR UPDATE 行锁：两个请求真正同时到达时，第一个锁行，第二个阻塞到第一个提交后
// 再读到新版本 → 409，杜绝"都读到旧版本同时通过"的竞态（2026-08-04 第二轮修复）。
const { lockAccountScope } = require('../repositories/lockAccountScope');

async function checkVersionInTxn(client, username, accountName, expectedVersion) {
  // FIX-06A：统一全仓加锁序 accounts FOR UPDATE -> account_data FOR UPDATE，消除交叉锁序死锁
  await lockAccountScope(client, { username, accountName });
  if (expectedVersion == null || expectedVersion === '') return;
  const ev = Number(expectedVersion);
  if (!Number.isFinite(ev)) return;
  const { rows } = await repository.select_account_data([username, accountName], client);
  const cur = rows[0] ? Number(rows[0].v) : 0;
  if (cur !== ev) throw bizError('数据已在其他窗口被修改，请刷新页面后重试', 409);
}

// ========== 主入口：新增交易（事务） ==========
// trade 字段：{ id?, code, name?, direction, price, quantity, amount?, commission?, stamp_tax?,
//              transfer_fee?, other_fee?, type?, subtype?, note?, date, created_at?, import_batch_id? }
// opts: { replaceId? } 替换已存在交易（修改场景）
// externalClient: 外部传入的 client（批量导入时由调用方开大事务，本函数不自行 BEGIN/COMMIT/RELEASE）
// expectedVersion: 乐观锁版本（事务内校验 account_data.version，不一致 409）
async function applyTrade(username, accountName, trade, externalClient = null, expectedVersion = null) {
  const t = Object.assign({}, trade);
  const rawCode = String(t.code == null ? '' : t.code).trim();
  // F-10-A：在代码规范化覆盖 t.subtype 之前锁定原始市场与资产细类提示，
  // 杜绝「000819.SZ + 深市 + 现金」「000819 + 天能动力 + 港股 + 现金」等带后缀/可归一代码绕过细类冲突检查。
  const origRawSubtype = String(t.subtype || '').trim();
  const origRawMarket = String(t.market || '').trim();
  const origRawCurrency = String(t.quote_currency || t.quoteCurrency || '').trim().toUpperCase();
  const hasExplicitCodeEx = /\.(SH|SZ|BJ|HK)$/i.test(rawCode) || /^(SH|SZ|BJ|HK)\d{5,6}$/i.test(rawCode);
  if (origRawSubtype === '现金' || origRawSubtype === '场外基金') {
    const origMarketUpper = origRawMarket.toUpperCase();
    const isExchangeMarketHint = ['沪市', '深市', '京市', '港股', '美股', 'SH', 'SZ', 'BJ', 'HK', 'HKEX', 'SEHK', 'SSE', 'SHSE', 'SZSE', 'BSE', 'CN', 'A股', 'US', 'USA', 'NASDAQ', 'NYSE'].includes(origMarketUpper);
    if (hasExplicitCodeEx || isExchangeMarketHint) {
      throw bizError(`证券 ${rawCode} 的市场/代码后缀与资产细类「${origRawSubtype}」冲突，请核对后再提交`, 400);
    }
  }
  // F-10：显式后缀/市场/细类/币种互相冲突（如 000921.SZ 配 HKD、000921.SZ 标港股、00921.HK 配 CNY）时，
  // 必须在写入交易、修改持仓和扣减现金之前立即拒绝，严禁继续按币种换算入账。
  const explicitMarket = explicitMarketOfHints(rawCode, {
    market: origRawMarket,
    subtype: origRawSubtype,
    currency: origRawCurrency,
  });
  if (explicitMarket === 'CONFLICT') {
    throw bizError(`证券代码 ${rawCode} 的市场、细类与币种相互冲突，请核对后再提交`, 400);
  }
  const identity = await resolveAmbiguousSecurity(
    rawCode,
    t.name,
    externalClient ? externalClient.query.bind(externalClient) : null,
    { market: origRawMarket, subtype: origRawSubtype, currency: origRawCurrency }
  );
  const normalizedCode = identity ? identity.code : classifyCode.normalizeCode(rawCode, t.name);
  if (normalizedCode) {
    t.code = normalizedCode;
    // 代码被主档校正/补齐时同步覆盖分类，避免港股沿用六位 A 股分类。
    if (identity || normalizedCode !== rawCode) {
      const codeInfo = identity || classifyCode(normalizedCode, t.name);
      if (codeInfo) {
        t.type = codeInfo.type;
        t.subtype = codeInfo.subtype;
        if (!identity && codeInfo.type === '股权') {
          const exMatch = /\.(SH|SZ|BJ|HK)$/i.exec(rawCode) || /^(SH|SZ|BJ|HK)\d/i.exec(rawCode);
          if (exMatch) {
            const exMap = { SH: '沪市', SZ: '深市', BJ: '京市', HK: '港股' };
            t.subtype = exMap[exMatch[1].toUpperCase()] || t.subtype;
          }
        }
      }
    }
  }
  const { price, quantity, amount } = validateTrade(t);
  const { tradeDate, executedAt } = splitTradeDateTime(t.date, t.created_at);
  const client = externalClient || await pool.connect();
  const ownTxn = !externalClient;
  try {
    if (ownTxn) await txControl.begin(client);
    // 幂等预检（2026-08-04）：event.id 已存在 → 直接返回成功，不校验版本。
    // 放在版本校验与主档名称冲突校验之前：双击/网络重试的第二个请求携带同一 id，
    // 即使主档名称后续变更也不应阻断已落库事件的幂等返回。
    if (t.id) {
      const idDup = await repository.select_trades_1([t.id, username, accountName], client);
      if (idDup.rows[0]) {
        if (ownTxn) await txControl.commit(client);
        return { ok: true, id: t.id, code: t.code, skipped: 'duplicate', cash: null, tradeDate: tradeDate };
      }
    }
    const effName = effectiveTradeName(t.name, t.code);
    // F-10-D：即使名称为空或等于代码，也必须校验代码、市场、交易所与主档之间是否已存在冲突。
    if (t.code) {
      const conflictCode = identity ? identity.code : (/\.(SH|SZ|BJ|HK)$/i.test(rawCode) ? rawCode : t.code);
      const checked = await detectCodeNameConflicts([{
        code: conflictCode,
        name: effName,
        market: t.market,
        subtype: t.subtype,
        quote_currency: t.quote_currency || t.quoteCurrency,
      }], client.query.bind(client), { throwOnError: true });
      const conflict = checked[0] && checked[0]._identityConflict;
      if (conflict) {
        const hint = conflict.nameCandidates && conflict.nameCandidates.length
          ? `（名称对应 ${conflict.nameCandidates.join(' / ')}）`
          : '';
        const err = new Error(`代码 ${conflict.code} 对应「${conflict.codeName}」，与证券名称/市场「${conflict.itemName}」不符，请核对后再提交${hint}`);
        err.status = 400;
        throw err;
      }
    }
    // F-10：最终解析出的证券市场与用户显式传入的市场/币种冲突时，必须在锁表、建户、写交易、改持仓和扣现金前拒绝，
    // 禁止出现「600000.SH 自动纠偏成沪市却仍按原始 HKD 扣款 873 元」或裸代码未查到主档时漏检。
    const codeClass = classifyCode(t.code, t.name);
    let normMarket = marketLabelOfFamilyOrRaw(origRawMarket || t.market, t.subtype, t.code);
    let normSubtype = classifyCode.normalizeSubtype(t.subtype);
    let normType = t.type || '';
    // #306：场内基金/可转债/无歧义代码在录入或导入时若市场或类型标签与代码规则冲突（如 161226 被误标为沪市/股票），
    // 按统一代码分类修正；00 开头 A/H 同形歧义仍以主档 resolveAmbiguousSecurity 为准，不在此猜测。
    const rawBareDigits = String(t.code || '').replace(/\D/g, '');
    const isUnambiguousCnCode = !identity && codeClass && !codeClass.isHK && codeClass.market !== 'us'
      && /^\d{6}$/.test(rawBareDigits) && (classifyCode.isFundEtfCode(rawBareDigits) || /^(11|12|60|68|30|92)/.test(rawBareDigits));
    if (identity) {
      normMarket = classifyCode.normalizeMarketLabel(identity.market, identity.subtype, identity.code) || normMarket;
      normSubtype = identity.subtype || normSubtype;
      normType = identity.type || normType;
    } else if (isUnambiguousCnCode) {
      if (codeClass.marketLabel && normMarket !== codeClass.marketLabel) normMarket = codeClass.marketLabel;
      if (classifyCode.isFundEtfCode(rawBareDigits) && (!normSubtype || normSubtype === '股票')) {
        normSubtype = codeClass.subtype;
        normType = codeClass.type;
      } else if (codeClass.subtype === '可转债' && normSubtype !== '可转债') {
        normSubtype = codeClass.subtype;
        normType = codeClass.type;
      }
    }
    const rawCurrencyHint = String(t.quote_currency || t.quoteCurrency || '').trim().toUpperCase();
    const expectedCurrency = normMarket === '港股' ? 'HKD' : 'CNY';
    if (rawCurrencyHint && (rawCurrencyHint === 'HKD' || rawCurrencyHint === 'CNY') && rawCurrencyHint !== expectedCurrency) {
      throw bizError(`证券 ${t.code} 属于${normMarket}（应为 ${expectedCurrency}），与传入币种 ${rawCurrencyHint} 冲突，请核对后再提交`, 400);
    }
    const rawMarketHint = String(t.market || '').trim();
    const rawMarketUpper = rawMarketHint.toUpperCase();
    if (rawMarketHint) {
      const rawHintFamily = marketFamilyOfLabel(
        ['港股', '沪市', '深市', '京市', '美股'].includes(rawMarketHint) ? rawMarketHint : '',
        '', '', rawMarketHint
      );
      const normFamilyCheck = marketFamilyOfLabel(normMarket, normSubtype, normType, '');
      if (rawHintFamily && normFamilyCheck && rawHintFamily !== normFamilyCheck) {
        throw bizError(`证券 ${t.code} 属于${normMarket}，与传入市场 ${rawMarketHint} 冲突，请核对后再提交`, 400);
      }
      if (rawMarketUpper === 'US' || rawMarketUpper === 'USA' || rawMarketHint === '美股') {
        if (normMarket && normMarket !== '美股') {
          throw bizError(`证券 ${t.code} 属于${normMarket}，与传入市场 ${rawMarketHint} 冲突，请核对后再提交`, 400);
        }
      }
    }
    // F-10-A：市场标签与非交易所资产细类（现金/场外基金）冲突时（如 深市 + 现金），必须在入账前拒绝。
    if ((origRawSubtype === '现金' || origRawSubtype === '场外基金' || normSubtype === '现金' || normSubtype === '场外基金')
      && ['沪市', '深市', '京市', '港股', '美股'].includes(normMarket)) {
      throw bizError(`证券 ${t.code} 的市场「${normMarket}」与资产细类「${origRawSubtype || normSubtype}」冲突，请核对后再提交`, 400);
    }
    const quoteCurrency = expectedCurrency;
    const incomingFamily = marketFamilyOfLabel(normMarket, origRawSubtype || normSubtype, normType, origRawMarket || t.market);
    const incomingExchange = exchangeOfMarketLabel(normMarket);
    // 乐观锁：独立事务时校验版本（外部事务由调用方统一校验一次）
    if (ownTxn) await checkVersionInTxn(client, username, accountName, expectedVersion);
    // P0-4（验收修复）：账户级并发锁——同账户的交易写入串行化。
    // 若账户行不存在（新账户首笔交易），INSERT ... ON CONFLICT 兜底建行并锁住；
    // 用 pg_advisory_xact_lock 按 (username,account_name) 哈希串行，保证两笔并发卖出不会同时通过校验。
    const { rows: lockRows } = await repository.select_accounts([username, accountName], client);
    // F-10-A/C：先按原始代码核对已有持仓，防跨市场/跨资产类别（含 美股/us/场外基金/现金）借用或清仓已有持仓；
    // 再解析主档身份；若确认属于同一 HK 主档且原始代码是 6 位补零形式（且无同码 CN 持仓冲突），统一归一为 5 位代码。
    const rawExistingRes = await repository.select_positions_for_identity([username, accountName, t.code], client);
    let existingPositions = (rawExistingRes && Array.isArray(rawExistingRes.rows)) ? rawExistingRes.rows : [];
    const assertPositionCompatible = (positionsList, checkCodeLabel, targetInstId = null) => {
      const matchedList = [];
      for (const ep of positionsList) {
        const epMarket = marketLabelOfFamilyOrRaw(ep.market, ep.subtype, ep.code);
        const epFamily = marketFamilyOfLabel(epMarket, ep.subtype, ep.type, ep.market);
        const epEx = exchangeOfMarketLabel(epMarket);
        const epName = effectiveTradeName(ep.name, ep.code);
        // F-10-A：只要任一方识别出市场族/资产族，就严禁与不同族或未识别族混用（禁止 美股/us/现金/场外基金 借用港股或 A 股持仓）
        if ((epFamily || incomingFamily) && epFamily !== incomingFamily) {
          throw bizError(`证券 ${checkCodeLabel} 与已有持仓身份冲突（已有：${epMarket || ep.market || ep.subtype || '未知'}/${ep.name || ep.code}，本次：${normMarket || t.market || normSubtype || '未知'}/${t.name || checkCodeLabel}），请核对后再提交`, 400);
        }
        const isLegacyCnLabelFix = !ep.instrument_id && isUnambiguousCnCode && codeClass && epEx && epEx !== exchangeOfMarketLabel(codeClass.marketLabel);
        if (epEx && incomingExchange && epEx !== incomingExchange && !isLegacyCnLabelFix) {
          throw bizError(`证券 ${checkCodeLabel} 与已有持仓交易所冲突（已有：${epMarket || ep.market}/${ep.name || ep.code}，本次：${normMarket}/${t.name || checkCodeLabel}），请核对后再提交`, 400);
        }
        if (ep.instrument_id != null && targetInstId != null && String(ep.instrument_id) !== String(targetInstId)) {
          throw bizError(`证券 ${checkCodeLabel} 与已有持仓主档 ID 冲突（已有：${ep.instrument_id}，本次：${targetInstId}），请核对后再提交`, 400);
        }
        if (effName && epName && !namesCompatible(effName, epName)) {
          const sameVerifiedInstrument = ep.instrument_id != null && targetInstId != null && String(ep.instrument_id) === String(targetInstId);
          if (!sameVerifiedInstrument) {
            throw bizError(`证券 ${checkCodeLabel} 与已有持仓名称冲突（已有：「${epName}」，本次：「${effName}」），请核对后再提交`, 400);
          }
        }
        matchedList.push(ep);
      }
      return matchedList;
    };
    let resolvedInstrumentId = null;
    let resolvedCanonicalCode = null;
    if (existingPositions.length > 0 || t.direction !== 'sell' || incomingFamily === 'HK') {
      try {
        const effPrice = require('./effectivePrice');
        const effRepo = require('../repositories/effectivePriceRepository');
        const digits = String(t.code || '').replace(/\D/g, '');
        const digitSet = new Set([digits].filter(Boolean));
        if (digits.length === 5) digitSet.add(digits.padStart(6, '0'));
        if (digits.length === 6 && digits.startsWith('0')) digitSet.add(digits.slice(-5));
        const candRes = await effRepo.listInstrumentIdentityCandidates([[...digitSet], [], tradeDate, []], client);
        const instruments = effPrice.buildInstrumentIndex(candRes && candRes.rows);
        // F-11：中文别名建仓（如 07489.HK 岚图汽车 vs 英文主档 VOYAH ...）复用统一可信别名佐证，
        // 确保与 buildInstrumentIdMap 及英文主档建仓关联到相同的 instrument_id。
        const corroboratedNames = [];
        if (effName) {
          const seenCanonical = new Set();
          for (const inst of instruments) {
            if (!digitSet.has(inst.digits) || !isCrossScriptNamePair(effName, inst.name)) continue;
            if (seenCanonical.has(inst.canonicalCode)) continue;
            seenCanonical.add(inst.canonicalCode);
            const aliases = await loadTrustedCrossScriptAliases({ canonical_code: inst.canonicalCode }, client.query.bind(client));
            corroboratedNames.push(...aliases);
          }
        }
        const matched = effPrice.resolveSubjectIdentity({
          code: t.code,
          name: effName,
          market: normMarket,
          subtype: normSubtype,
        }, instruments, { corroboratedNames });
        if (matched && matched.verified && matched.instrumentId) {
          resolvedInstrumentId = matched.instrumentId;
          resolvedCanonicalCode = matched.canonicalCode || null;
        }
      } catch (_) {}
    }
    // 先校验当前原始代码上的已有持仓（拦截 000819.SZ 持仓被 000819 HK 交易改写）
    let matchingExistingPositions = assertPositionCompatible(existingPositions, t.code, resolvedInstrumentId);
    // F-10-C：若主档已确认是 HK 五位代码（如 00819.HK）且输入为六位补零（如 000819），
    // 在确认原始代码无冲突持仓后统一归一为五位规范代码，并同步查找历史六位补零 HK 持仓，杜绝重复建仓与虚假可卖 0。
    if (incomingFamily === 'HK' && resolvedCanonicalCode && /^\d{5}\.HK$/i.test(resolvedCanonicalCode)) {
      const hkPlainCode = resolvedCanonicalCode.slice(0, 5);
      if (t.code !== hkPlainCode && matchingExistingPositions.length === 0) {
        t.code = hkPlainCode;
        const canonExistingRes = await repository.select_positions_for_identity([username, accountName, t.code], client, incomingFamily);
        existingPositions = (canonExistingRes && Array.isArray(canonExistingRes.rows)) ? canonExistingRes.rows : [];
        matchingExistingPositions = assertPositionCompatible(existingPositions, t.code, resolvedInstrumentId);
      } else if (t.code === hkPlainCode && matchingExistingPositions.length === 0) {
        const hkExistingRes = await repository.select_positions_for_identity([username, accountName, t.code], client, incomingFamily);
        existingPositions = (hkExistingRes && Array.isArray(hkExistingRes.rows)) ? hkExistingRes.rows : [];
        matchingExistingPositions = assertPositionCompatible(existingPositions, t.code, resolvedInstrumentId);
      }
    }
    let accountId = lockRows.length ? lockRows[0].id : null;
    if (lockRows.length === 0) {
      const acctId = require('crypto').createHash('sha256').update(username + '\n' + accountName).digest('hex');
      await repository.insert_accounts([acctId, username, accountName], client);
      const re = await repository.select_accounts([username, accountName], client);
      accountId = re.rows[0].id;
    }
    // 卖出校验：可卖数量 = 当前持仓（同市场族） + 本笔卖出自身数量（若为替换已有卖出，则 + 被替换卖出量）
    if (t.direction === 'sell') {
      const held = await heldQuantity(client, username, accountName, t.code, incomingFamily);
      let avail = held;
      if (t.id) {
        const old = await repository.select_trades_2([username, accountName, t.id], client);
        if (old.rows[0]) {
          const o = old.rows[0];
          if (o.direction === 'sell') avail += Number(o.quantity) || 0; // 被替换的旧卖出不算占用
          else avail -= Number(o.quantity) || 0; // 旧买入先回滚再重放
        }
      }
      if (avail < quantity) {
        throw bizError('卖出数量超过当前可用持仓（可卖 ' + Math.max(0, avail) + '，卖出 ' + quantity + '）');
      }
    }
    // 写交易（替换走 UPDATE，新增走 INSERT；ON CONFLICT 兜底幂等）
    const tradeId = t.id || require('crypto').randomBytes(8).toString('hex');
    // P1-4 服务端导入幂等：同账户+同批次+代码+交易日+方向+价格+数量 视为重复导入，跳过（不新增、不重算）
    // 验收修复：查重必须限定 username/account_name，防相同批次号跨账户互相冲突
    if (t.import_batch_id) {
      const dup = await repository.select_trades_3([username, accountName, t.import_batch_id, t.code, tradeDate, t.direction, price, quantity], client, incomingFamily);
      if (dup.rows[0]) {
        if (ownTxn) await txControl.commit(client);
        return { ok: true, id: dup.rows[0].id, code: t.code, skipped: 'duplicate', cash: null, tradeDate: tradeDate };
      }
    }
    let fxRate = quoteCurrency === 'CNY' ? 1 : Number(t.fx_rate_to_cny || t.fxRateToCny);
    if (quoteCurrency === 'HKD' && !(fxRate > 0)) {
      const fx = await repository.select_market_fx_rates([tradeDate], client);
      fxRate = fx.rows[0] ? Number(fx.rows[0].rate) : 0;
    }
    if (quoteCurrency === 'HKD' && !(fxRate > 0)) throw bizError('港股交易缺少成交日港币兑人民币汇率，不能入账');
    const amountCny = quoteCurrency === 'CNY' ? amount : round(amount * fxRate, 4);
    const currencyStatus = 'complete';
    await repository.insert_trades([tradeId, username, accountName, accountId, t.date || '', t.created_at || nowStr(), tradeDate, executedAt,
       t.import_batch_id || null,
       t.code, t.name || '', t.direction, price, quantity, amount, quoteCurrency, fxRate, amountCny, currencyStatus,
       round(Number(t.commission) || 0, 4), round(Number(t.stamp_tax) || 0, 4),
       round(Number(t.transfer_fee) || 0, 4), round(Number(t.other_fee) || 0, 4),
       normType, normMarket, normSubtype, t.note || ''], client);
    // 重算该证券持仓（限定同市场族与同主档 HK 五/六位代码变体）：数量 + 移动加权成本（写 cost，不写 price）
    // F-10-A：卖出交易启用 strict=true 重放，防止补录早于买入日期的历史卖出被静默截断为 0 而现金虚增。
    const sec = await recomputeSecurityWithIds(client, username, accountName, t.code, t.direction === 'sell', incomingFamily);
    // F-10-A 账实一致性硬约束：刚写入的交易必须进入同身份重算范围，否则整笔回滚，杜绝扣款成功但持仓不变/为 0。
    if (!sec.replayedIds.has(String(tradeId))) {
      throw bizError(`证券 ${t.code} 新写入交易未能参与同身份持仓重算，已回滚本次交易`, 409);
    }
    // 更新或新建持仓行（保持现有行的 price=当前行情价不动；仅更新 quantity/cost，且限定同市场族并核对影响行数）
    if (matchingExistingPositions.length > 0) {
      if (sec.quantity > 0) {
        // 2026-08-04 阻断修复：adjust 时同步名称/类型/市场/细类/备注（非空才更新，防覆盖已有值），
        // 否则服务器返回后会把页面上刚改的元数据恢复成旧值；名称等于代码时不覆盖已有证券名称。
        const updRes = await repository.update_positions([username, accountName, t.code, sec.quantity, sec.cost,
           effName, normType, normSubtype, t.note || '', normMarket, resolvedInstrumentId], client, incomingFamily);
        if (updRes && typeof updRes.rowCount === 'number' && updRes.rowCount === 0) {
          throw bizError(`证券 ${t.code} 持仓更新未命中同市场记录，已取消本次交易`, 409);
        }
      } else {
        // 全部卖出 → 持仓归零删除（仅限同市场族）
        const delRes = await repository.delete_positions([username, accountName, t.code], client, incomingFamily);
        if (delRes && typeof delRes.rowCount === 'number' && delRes.rowCount === 0) {
          throw bizError(`证券 ${t.code} 持仓删除未命中同市场记录，已取消本次交易`, 409);
        }
      }
      // 多余同 code 同市场族行（历史重复）合并删除：保留一行，其余删除
      await repository.delete_positions_1([username, accountName, t.code], client, incomingFamily);
    } else if (sec.quantity > 0) {
      // 首次建仓：cost=移动加权成本；当前价等待交易提交后的行情刷新，不能把成交价当行情价；
      // 名称等于代码（effName 为空）时不得写入代码充当证券名称，防估值误报 identity_conflict。
      const posId = require('crypto').randomBytes(8).toString('hex');
      await repository.insert_positions([posId, username, accountName, accountId, t.code, effName, 0, sec.quantity, sec.cost, normType || '股权', normMarket, normSubtype, resolvedInstrumentId], client);
    }
    // 标记净值边界 + 同步提升 account_data 总版本/交易版本（P0-1：防旧页面全量保存覆盖）
    await markNavDirty(client, username, accountName, tradeDate, 'trade');
    // open/adjust 直接改写 positions 的数量与成本（期初建仓、清仓、换股结算等），
    // 只升 trade_version 不升 pos_version 会让旧页面带着旧持仓版本通过校验，把账本写入覆盖掉。
    if (t.direction === 'adjust' || t.direction === 'open') {
      await markNavDirty(client, username, accountName, tradeDate, 'position');
    }
    // 账户修订号（accounts 表版本，与 account_data 版本各自独立语义）
    await repository.update_accounts([username, accountName], client);
    const cash = await recomputeCash(client, username, accountName);
    if (ownTxn) await txControl.commit(client);
    return { ok: true, id: tradeId, code: t.code, cash: cash, tradeDate: tradeDate };
  } catch (e) {
    if (ownTxn) await txControl.rollback(client);
    throw e;
  } finally {
    if (ownTxn) client.release();
  }
}

// 交易事务提交后立即刷新受影响证券的当前行情。
// 行情失败不回滚已经保存的交易；新持仓保持 price=0，由页面显示待刷新状态。
// fetcher 仅用于确定性测试，生产默认使用统一批量行情入口并复用全局短 TTL 缓存。
async function refreshPositionPrices(username, accountName, codes, options = {}) {
  const uniqueCodes = [...new Set((codes || [])
    .map(code => String(code == null ? '' : code).trim().toUpperCase())
    .filter(Boolean))];
  if (!uniqueCodes.length) return { ok: true, refreshed: [], unavailable: [] };

  let quotes;
  try {
    const fetcher = options.fetchQuotesByCodes || fetchQuotesByCodes;
    quotes = await fetcher(uniqueCodes, { caller: 'service:tradeLedger.refreshPrices', ...(options.quoteOptions || {}) });
  } catch (e) {
    console.warn('[ledger] 交易已保存，但行情刷新失败:', e.message);
    return { ok: false, refreshed: [], unavailable: uniqueCodes, error: '行情刷新失败' };
  }

  const refreshed = [];
  const unavailable = [];
  const client = await pool.connect();
  try {
    await txControl.begin(client);
    for (const code of uniqueCodes) {
      const quote = quotes && (quotes[code] || quotes[String(code).toUpperCase()]);
      const price = Number(quote && quote.price);
      if (!Number.isFinite(price) || price <= 0) {
        unavailable.push(code);
        continue;
      }
      const quoteMarketHint = quote && (quote.market || quote.quote_market || (quote.currency === 'HKD' ? '港股' : (quote.currency === 'CNY' ? '沪市' : '')));
      const quoteSymbol = String(quote && (quote.symbol || quote.quote_symbol || '') || '').toLowerCase();
      const quoteFamily = marketFamilyOfLabel(
        marketLabelOfFamilyOrRaw(quoteMarketHint, '', code),
        '',
        '',
        quoteMarketHint || (quoteSymbol.startsWith('hk') ? 'HK' : (quoteSymbol.startsWith('sh') || quoteSymbol.startsWith('sz') || quoteSymbol.startsWith('bj') ? 'CN' : ''))
      );
      const result = await repository.update_positions_1([round(price, 4), username, accountName, code], client, quoteFamily);
      if (result.rowCount > 0) refreshed.push({ code, price: round(price, 4), quoteTime: quote.quote_time || null });
      else unavailable.push(code);
    }
    if (refreshed.length > 0) {
      await repository.insert_account_data([username, accountName], client);
    }
    await txControl.commit(client);
    return { ok: true, refreshed, unavailable };
  } catch (e) {
    await txControl.rollback(client).catch(() => {});
    console.warn('[ledger] 交易已保存，但行情价格落库失败:', e.message);
    return { ok: false, refreshed: [], unavailable: uniqueCodes, error: '行情刷新失败' };
  } finally {
    client.release();
  }
}

// ========== 批量期初建仓/调整（单事务，2026-08-04 阻断修复） ==========
// 原实现循环调用 applyTrade 各自开事务，中间一条失败 → 前面已入库，出现"提示失败但导入了一部分"。
// 改为外部传入同一 client，所有事件在同一个事务内执行：任一条失败 → 整体 ROLLBACK。
// expectedVersion：批量开始时校验一次 account_data.version（乐观锁）。
async function applyTradesBatch(username, accountName, events, expectedVersion = null) {
  const client = await pool.connect();
  const ids = [];
  const codes = [];
  try {
    await txControl.begin(client);
    await checkVersionInTxn(client, username, accountName, expectedVersion);
    for (const event of events) {
      const r = await applyTrade(username, accountName, event, client);
      ids.push(r.id);
      if (r.code) codes.push(r.code);
    }
    await txControl.commit(client);
    return { ok: true, ids, codes: [...new Set(codes)], added: ids.length };
  } catch (e) {
    await txControl.rollback(client);
    throw e;
  } finally {
    client.release();
  }
}

// ========== 删除交易（事务） ==========
// 策略（方案阶段二）：从被删交易日起重放该证券持仓与账户现金；被删交易不是最后一条时，
// 由重放逻辑自然处理（删除后剩余交易按序重算数量/成本/现金）。
// expectedVersion：乐观锁版本（2026-08-04 第三轮修复：删除也必须在同一事务内校验版本，
// 否则旧窗口仍能删除新窗口正在处理的数据）
async function deleteTrade(username, accountName, tradeId, expectedVersion = null) {
  const client = await pool.connect();
  try {
    await txControl.begin(client);
    await checkVersionInTxn(client, username, accountName, expectedVersion);
    // 账户级并发锁（与 applyTrade 同锁，防删除与新增并发交错）
    await repository.select_accounts([username, accountName], client);
    const del = await repository.delete_trades([username, accountName, tradeId], client);
    if (del.rowCount === 0) throw bizError('交易不存在', 404);
    const code = del.rows[0].code;
    const delMarketLabel = marketLabelOfFamilyOrRaw(del.rows[0].market, del.rows[0].subtype, code);
    const delFamily = marketFamilyOfLabel(delMarketLabel, del.rows[0].subtype, del.rows[0].type, del.rows[0].market);
    // 重放该证券（限定同市场族）：剩余交易若出现超卖（历史缺口/后续依赖）→ strict 抛错拒绝删除，改用冲正交易
    const sec = await recomputeSecurity(client, username, accountName, code, true, delFamily);
    const posRes = await repository.select_positions_for_identity([username, accountName, code], client, delFamily);
    const matchingPos = (posRes.rows || []).filter(r => {
      const pf = marketFamilyOfLabel(marketLabelOfFamilyOrRaw(r.market, r.subtype, r.code), r.subtype, r.type, r.market);
      return !delFamily || !pf || pf === delFamily;
    });
    if (matchingPos[0]) {
      if (sec.quantity > 0) {
        await repository.update_positions_2([username, accountName, code, sec.quantity, sec.cost], client, delFamily);
        // F-10-C：合并删除历史五/六位重复 HK 持仓行，避免重算后出现多条各 100 股的持仓
        await repository.delete_positions_1([username, accountName, code], client, delFamily);
      } else {
        await repository.delete_positions([username, accountName, code], client, delFamily);
      }
    } else if (sec.quantity > 0) {
      // F-10-C：撤销清仓卖出后持仓行已不存在，必须按重算结果重新建回持仓行（并尽量关联主档 ID）
      const restoreCode = (delFamily === 'HK' && /^0\d{5}$/.test(String(code || ''))) ? String(code).slice(-5) : code;
      const restoreName = effectiveTradeName(del.rows[0].name, restoreCode);
      let restoreInstId = null;
      try {
        const effPrice = require('./effectivePrice');
        const effRepo = require('../repositories/effectivePriceRepository');
        const digits = String(restoreCode || '').replace(/\D/g, '');
        const digitSet = new Set([digits].filter(Boolean));
        if (digits.length === 5) digitSet.add(digits.padStart(6, '0'));
        if (digits.length === 6 && digits.startsWith('0')) digitSet.add(digits.slice(-5));
        const candRes = await effRepo.listInstrumentIdentityCandidates([[...digitSet], [], del.rows[0].trade_date || todayCN(), []], client);
        const instruments = effPrice.buildInstrumentIndex(candRes && candRes.rows);
        const matched = effPrice.resolveSubjectIdentity({
          code: restoreCode,
          name: restoreName,
          market: delMarketLabel,
          subtype: del.rows[0].subtype || '股票',
        }, instruments);
        if (matched && matched.verified && matched.instrumentId) restoreInstId = matched.instrumentId;
      } catch (_) {}
      const posId = require('crypto').randomBytes(8).toString('hex');
      await repository.insert_positions([
        posId, username, accountName, del.rows[0].account_id || null,
        restoreCode, restoreName, 0, sec.quantity, sec.cost,
        del.rows[0].type || '股权', delMarketLabel, del.rows[0].subtype || '股票', restoreInstId,
      ], client);
    }
    // 重算现金 + 修订号
    const fromDate = del.rows[0].trade_date || todayCN();
    await markNavDirty(client, username, accountName, fromDate, 'trade');
    await repository.update_accounts([username, accountName], client);
    const cash = await recomputeCash(client, username, accountName);
    await txControl.commit(client);
    return { ok: true, cash: cash, fromDate: fromDate };
  } catch (e) {
    await txControl.rollback(client);
    throw e;
  } finally {
    client.release();
  }
}

// 清空全部交易（P1-1 验收修复）：清空交易会立即制造账实不一致（持仓还在、交易依据消失、现金跳变）。
// 整改：禁止直接清空——返回业务错误，提示用户逐笔删除或用期初事件重建。
async function clearTrades(username, accountName) {
  throw bizError('不支持直接清空全部交易：清空会破坏持仓与现金的一致性。请逐笔删除交易，或用期初/调整事件重建持仓。');
}

// 删除单条现金流（方案阶段一第 5 条：删除后立即重算现金并返回最新结果）
// expectedVersion：乐观锁版本（2026-08-04 第三轮修复：删除也须事务内校验版本）
async function deleteCashFlow(username, accountName, flowId, expectedVersion = null) {
  const client = await pool.connect();
  try {
    await txControl.begin(client);
    await checkVersionInTxn(client, username, accountName, expectedVersion);
    // 读取被删现金流原日期（验收修复：历史净值须从该日期起重算，而非仅今天）
    const del = await repository.delete_cash_flows([username, accountName, flowId], client);
    if (del.rowCount === 0) throw bizError('现金流记录不存在', 404);
    const fromDate = (del.rows[0].date || '').slice(0, 10) || todayCN();
    // 现金流变更 → 提升 account_data 总版本 + cashflow_version（P0-1）
    await markNavDirty(client, username, accountName, fromDate, 'cashflow');
    await repository.update_accounts([username, accountName], client);
    const cash = await recomputeCash(client, username, accountName);
    await txControl.commit(client);
    return { ok: true, cash: cash, fromDate: fromDate };
  } catch (e) {
    await txControl.rollback(client);
    throw e;
  } finally {
    client.release();
  }
}

// 当前时间字符串 YYYY-MM-DD HH:MM:SS
function nowStr() {
  const value = CoreDate.dateTimeInZone(new Date(), 'Asia/Shanghai');
  if (!value) throw new TypeError('无法计算上海账本时间');
  return value;
}

// 新增现金流（方案阶段二-2：局部接口替代 saveData 全量保存）
// cf.id 由前端生成（幂等键）：同一 id 重复提交 → ON CONFLICT DO NOTHING，不新增第二条（2026-08-04 修复）
// expectedVersion：乐观锁版本（事务内校验 account_data.version，不一致 409）
async function addCashFlow(username, accountName, cf, expectedVersion = null) {
  if (!cf || typeof cf.amount !== 'number' || !Number.isFinite(cf.amount)) throw bizError('请填写有效的金额');
  if ((cf.origin && cf.origin !== 'manual') || (cf.flow_type && cf.flow_type !== 'external_transfer') || (cf.status && cf.status !== 'confirmed')) throw bizError('现金收益须通过受控入口');
  const date = CoreDate.normalizeBusinessDate(cf.date);
  if (!date) throw bizError('日期格式错误');
  const client = await pool.connect();
  try {
    await txControl.begin(client);
    // 幂等预检（2026-08-04）：同一 cf.id 已存在 → 直接返回成功，不校验版本
    // （双击/网络重试的第二个请求带同一 id 与同一旧版本号，若先校验版本会 409）
    if (cf.id) {
      const idDup = await repository.select_cash_flows([cf.id, username, accountName], client);
      if (idDup.rows[0]) {
        if (idDup.rows[0].origin !== 'manual') throw bizError('不能覆盖自动或导入流水', 409);
        await txControl.commit(client);
        const result = await loadLedgerResult(username, accountName);
        return { ok: true, id: cf.id, cash: null, data: result, skipped: 'duplicate' };
      }
    }
    await checkVersionInTxn(client, username, accountName, expectedVersion);
    const { rows: aRows } = await repository.select_accounts([username, accountName], client);
    const accountId = aRows.length ? aRows[0].id : null;
    const flowId = cf.id || require('crypto').randomBytes(8).toString('hex');
    const createdAt = cf.created_at || nowStr();
    const ins = await repository.insert_cash_flows([flowId, username, accountName, accountId, date, createdAt, round(cf.amount, 2), cf.note || ''], client);
    if (ins.rowCount === 0) {
      // 幂等命中：同一 id 已存在，不重复新增
      await txControl.commit(client);
      const result = await loadLedgerResult(username, accountName);
      return { ok: true, id: flowId, cash: null, data: result, skipped: 'duplicate' };
    }
    await markNavDirty(client, username, accountName, date, 'cashflow');
    await repository.update_accounts([username, accountName], client);
    const cash = await recomputeCash(client, username, accountName);
    await txControl.commit(client);
    const result = await loadLedgerResult(username, accountName);
    return { ok: true, id: flowId, cash, data: result };
  } catch (e) {
    await txControl.rollback(client);
    throw e;
  } finally {
    client.release();
  }
}

module.exports = {
  markNavDirty,
  applyTrade,
  applyTradesBatch,
  refreshPositionPrices,
  checkVersionInTxn,
  loadLedgerResult,
  deleteTrade,
  clearTrades,
  addCashFlow,
  deleteCashFlow,
  recomputeSecurity,
  recomputeCash,
  validateTrade,
  splitTradeDateTime,
  bizError,
  tradeNetDelta,
  nowStr,
};

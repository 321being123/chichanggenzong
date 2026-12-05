#!/usr/bin/env node
// 市场周期「常见指数」发布功能验收探针（2026-12-05，常见指数实时链路事故后补的发布防线）。
// 背景：0.9.6.22 发布验收只核对 /health、静态资源与反馈回写，实时链路从未触发却未被发现。
// 本探针直接调用与页面相同的服务入口 getIndicesOverview()，按当前市场状态给出功能结论：
//   - 当日已开盘（含收盘后）：每只所属市场已开盘的指数必须 isRealtime=true，或历史库已落当日收盘；
//     否则 FUNC_FAIL（退出码 3）。
//   - 两市均休市：FUNC_CLOSED（退出码 0），只报告是否用缓存收盘补位；实时能力须在下一交易时段复跑本探针。
//   - 读取异常：FUNC_UNKNOWN（退出码 2），不是通过。
// 副作用说明：开盘时与一次页面访问相同——经统一 Guard 最多发起 1 次腾讯批量报价（15 分钟共享缓存），
// 并写入 market_quote_cache；休市时零外采、只读。不写业务事实表，不打印凭据。
//
// 用法（服务器上，应用用户）：
//   cd /opt/portfolio && sudo -u portfolio-app /usr/bin/node server/scripts/acceptMarketCycleIndices.js
'use strict';

require('dotenv').config();

const { MARKET_INDICES } = require('../domain/marketIndexCatalog');
const svc = require('../services/marketCycleIndicesService');
const marketState = require('../services/marketState');
const { loadCache } = require('../repositories/tencentQuoteCacheRepository');

// 纯判定：便于回归测试直接驱动，不依赖数据库。
function evaluateIndicesAcceptance({ states, overview }) {
  const failures = [];
  const rows = [];
  let anyOpen = false;
  for (const meta of MARKET_INDICES) {
    const st = states[meta.market] || {};
    const opened = svc.isMarketOpenedToday(st);
    if (opened) anyOpen = true;
    const item = (overview.indices || []).find(i => i.indexCode === meta.indexCode) || {};
    const ingestedToday = Boolean(st.businessDate && item.latestDate && item.latestDate >= st.businessDate);
    const ok = !opened || item.isRealtime === true || ingestedToday;
    if (!ok) failures.push(`${meta.indexCode}:open_without_realtime`);
    rows.push({
      index: meta.indexCode, market: meta.market, marketOpened: opened,
      isRealtime: item.isRealtime === true, displayTime: item.displayTime || null,
      latestDate: item.latestDate || null, closeSource: item.closeSource || 'history', ok,
    });
  }
  if (anyOpen && overview.marketOpen !== true) failures.push('overview_marketOpen_false');
  const verdict = failures.length ? 'FUNC_FAIL' : (anyOpen ? 'FUNC_OK' : 'FUNC_CLOSED');
  return { verdict, failures, rows };
}

async function main() {
  const raw = await marketState.getCurrentMarketStates();
  const states = svc.normalizeMarketStates(raw);
  const overview = await svc.getIndicesOverview();
  const cached = await loadCache(MARKET_INDICES.map(m => m.tencentCode).filter(Boolean));
  const result = evaluateIndicesAcceptance({ states, overview });
  const summary = {
    verdict: result.verdict,
    checkedAt: `${raw.businessDate} ${raw.time}`,
    markets: Object.fromEntries(['CN', 'HK'].map(m => [m, {
      status: states[m].status, businessDate: states[m].businessDate,
      isTradingNow: states[m].isTradingNow, isAfterMarketClose: states[m].isAfterMarketClose,
    }])),
    overview: { marketOpen: overview.marketOpen, hasRealtime: overview.hasRealtime, lastDataTime: overview.lastDataTime, asOfDate: overview.asOfDate },
    quoteCacheRows: cached.size,
    failures: result.failures,
    indices: result.rows,
  };
  console.log(JSON.stringify(summary, null, 2));
  if (result.verdict === 'FUNC_CLOSED') console.log('提示：两市休市，实时能力须在下一交易时段复跑本探针确认 FUNC_OK。');
  return result.verdict === 'FUNC_FAIL' ? 3 : 0;
}

if (require.main === module) {
  main()
    .then(async code => {
      try { await require('../db/connection').pool.end(); } catch (_) {}
      process.exit(code);
    })
    .catch(async error => {
      console.log(JSON.stringify({ verdict: 'FUNC_UNKNOWN', error: String(error && error.message || error) }));
      try { await require('../db/connection').pool.end(); } catch (_) {}
      process.exit(2);
    });
}

module.exports = { evaluateIndicesAcceptance };

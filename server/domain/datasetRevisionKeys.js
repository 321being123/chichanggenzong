'use strict';

// 统一失效协议（2026-12-28 全站提速方案 12.8）的权威修订键清单。
// 原则：纯常量与静态映射，0 SQL / 0 网络 / 0 DOM；
// 凡写入对应基础事实表或投影表的事务，必须在同一事务内推进下列修订键。

const DATASET_REVISION_KEYS = Object.freeze({
  BOND_LIST_DAILY: 'bond_list:daily',
  BOND_LIST_QUOTES: 'bond_list:quotes',
  COMMON_INDICES_HISTORY: 'common_indices:history',
  COMMON_INDICES_CN10Y: 'common_indices:cn10y',
  COMMON_INDICES_QUOTES: 'common_indices:quotes',
  HK_FX_RATE: 'fx:HKD:CNY',
  STOCK_SELECTION_INPUTS_CN: 'stock_selection:inputs:CN',
  STOCK_SELECTION_INPUTS_HK: 'stock_selection:inputs:HK',
  STOCK_SELECTION_PUBLICATION_CN: 'stock_selection:pub:CN',
  STOCK_SELECTION_PUBLICATION_HK: 'stock_selection:pub:HK',
});

// 供审计、门禁与跨进程失效路由复核的写入口→修订键→消费者登记表
const DATASET_REVISION_REGISTRY = Object.freeze([
  Object.freeze({
    key: DATASET_REVISION_KEYS.BOND_LIST_DAILY,
    writers: [
      'convertibleBondListService.buildDailyMetrics',
      'convertibleBondCycleServiceRepository.upsertDailyMetrics',
      'convertibleBondAnalysisStore',
      'convertibleBondRedemptionServiceRepository',
      'bondSafetyServiceRepository',
      'bondSafetyTushareRepository',
      'stockProjectionRepository',
      'marketCloseRepository',
    ],
    consumers: ['convertibleBondListService.getBondList'],
  }),
  Object.freeze({
    key: DATASET_REVISION_KEYS.BOND_LIST_QUOTES,
    writers: ['tencentQuoteCacheRepository.saveCache', 'marketRepository.saveDailyQuoteCache'],
    consumers: ['convertibleBondListService.getBondList'],
  }),
  Object.freeze({
    key: DATASET_REVISION_KEYS.COMMON_INDICES_HISTORY,
    writers: [
      'marketYieldRepository.saveHsiIndexHistory',
      'marketYieldRepository.saveIndexValuationHistoryRows',
      'marketYieldRepository.saveCsi300Valuations',
    ],
    consumers: ['marketCycleIndicesService.getIndicesOverview', 'marketCycleIndicesService.getIndexHistory'],
  }),
  Object.freeze({
    key: DATASET_REVISION_KEYS.COMMON_INDICES_CN10Y,
    writers: ['marketYieldRepository.saveChinaYield'],
    consumers: ['marketCycleIndicesService.getIndicesOverview', 'marketCycleIndicesService.getIndexHistory'],
  }),
  Object.freeze({
    key: DATASET_REVISION_KEYS.COMMON_INDICES_QUOTES,
    writers: ['tencentQuoteCacheRepository.saveCache'],
    consumers: ['marketCycleIndicesService.getIndicesOverview'],
  }),
  Object.freeze({
    key: DATASET_REVISION_KEYS.HK_FX_RATE,
    writers: [
      'fxRateRepository.upsertRate',
      'navImportRepository.upsertHkdCnyRate',
      'repairFxRateHistory',
    ],
    consumers: ['routes/market.hkrate', 'jobs/hkRate', 'db/accounts'],
  }),
  Object.freeze({
    key: DATASET_REVISION_KEYS.STOCK_SELECTION_INPUTS_CN,
    writers: ['stockProjectionRepository', 'pbProjectionRepository', 'stockSelectionRepository'],
    consumers: ['stockSelectionService.loadScreenDataset'],
  }),
  Object.freeze({
    key: DATASET_REVISION_KEYS.STOCK_SELECTION_INPUTS_HK,
    writers: ['stockProjectionRepository', 'pbProjectionRepository', 'stockSelectionRepository'],
    consumers: ['stockSelectionService.loadScreenDataset'],
  }),
]);

function selectionInputRevisionKey(market) {
  return String(market || 'CN').toUpperCase() === 'HK'
    ? DATASET_REVISION_KEYS.STOCK_SELECTION_INPUTS_HK
    : DATASET_REVISION_KEYS.STOCK_SELECTION_INPUTS_CN;
}

function selectionPublicationRevisionKey(market) {
  return String(market || 'CN').toUpperCase() === 'HK'
    ? DATASET_REVISION_KEYS.STOCK_SELECTION_PUBLICATION_HK
    : DATASET_REVISION_KEYS.STOCK_SELECTION_PUBLICATION_CN;
}

module.exports = {
  DATASET_REVISION_KEYS,
  DATASET_REVISION_REGISTRY,
  selectionInputRevisionKey,
  selectionPublicationRevisionKey,
};

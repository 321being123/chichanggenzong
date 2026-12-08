const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..', '..');
const navJob = fs.readFileSync(path.join(root, 'server', 'jobs', 'navSnapshot.js'), 'utf8');
// 2026-12-08：锚点判定与交易重放统一收口到 domain/holdingsTimeline（navSnapshot/replayNav/navAttribution 共用）。
const timeline = fs.readFileSync(path.join(root, 'server', 'domain', 'holdingsTimeline.js'), 'utf8');
const snapshot = navJob + '\n' + timeline;
const tables = fs.readFileSync(path.join(root, 'public', 'shared', 'core-tables.js'), 'utf8');
const { getJobDefinition } = require('../services/jobDefinitions');

assert(/latestPositionAnchor/.test(navJob) && /resolvePositionAnchor/.test(navJob), '净值快照必须经统一时间线识别历史持仓锚点');
assert(/manual_reconciliation/.test(timeline) && /snapshotSource === 'imported'/.test(timeline), '净值快照必须优先使用人工校准或券商导入快照');
assert(/holdingCutoffs/.test(timeline) && /人工校准快照按证券覆盖/.test(timeline), '部分人工校准不得覆盖券商全量持仓底座');
assert(/day <= cutoff/.test(timeline), '净值快照只能重放对应证券锚点之后的交易');
assert(/holdingCode\(trade\.code, trade\.name\)/.test(timeline), '净值快照必须兼容历史港股代码别名');
assert(/missingCodes/.test(snapshot) && /failedDatasets: \['nav_snapshot'\]/.test(snapshot), '缺行情代码必须返回可诊断的失败结果');
// 单账户缺口改由账户级分区 nav_snapshot_account 与账户级告警承载（ADR-0003 2026-12-08），不再静默，也不拖垮全站。
assert(/failedAccounts/.test(navJob) && /result\.ok/.test(navJob) && /nav_snapshot_account/.test(navJob), '单账户失败必须有账户级分区与告警证据');
assert.strictEqual(getJobDefinition('nav_snapshot').freshnessGate, false, '单账户已有今日快照不得短路其他账户的净值任务');
assert(/liveAttribution\.complete === true/.test(tables) && /liveAttribution\.currentDate === todayCN\(\)/.test(tables),
  '页面今日涨跌必须依赖服务端按各持仓市场日历验证完整的归因');
assert(!/hasPreviousTradingSnapshot/.test(tables), '页面不得用 A 股交易日间隔替代跨市场净值归因');

console.log('nav snapshot regression tests passed');

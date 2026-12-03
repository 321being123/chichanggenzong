// -*- coding: utf-8 -*-
// 前端 ipo.js 纯函数单元测试（无浏览器环境，用 vm 加载 + 桩函数）。
// 覆盖用户2026-07-15 改动：ipoFmt(nan守卫) / ipoShdRatioPct(股东配售率) /
//   ipoShdShares(配售10张股数) / ipoCurrentStage·ipoProgressDate·ipoAnnounced(方案进展/进展公告日)。
// 运行：node test_ipo_frontend.js
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const IPO_JS = path.join(__dirname, "..", "public", "js", "ipo.js");
const code = fs.readFileSync(IPO_JS, "utf8");

const noop = () => {};
const sandbox = {
  console,
  // 浏览器依赖桩（仅被函数体引用，加载不会触发）
  escapeHtml: (s) => String(s == null ? "" : s),
  api: () => "",
  showToast: noop,
  document: { getElementById: () => null, querySelectorAll: () => [] },
  window: {},
  fetch: () => Promise.resolve({ json: () => ({}) }),
  setTimeout,
};
vm.createContext(sandbox);
vm.runInContext(code, sandbox);

let PASS = 0, FAIL = 0;
function check(name, cond, detail) {
  if (cond) { PASS++; console.log("  [PASS] " + name + (detail ? " " + detail : "")); }
  else { FAIL++; console.log("  [FAIL] " + name + (detail ? " " + detail : "")); }
}

console.log("== A. ipoFmt (NaN/空 守卫) ==");
check("null -> -", sandbox.ipoFmt(null) === "-");
check("undefined -> -", sandbox.ipoFmt(undefined) === "-");
check("空串 -> -", sandbox.ipoFmt("") === "-");
check("'nan' -> -", sandbox.ipoFmt("nan") === "-");
check("'NaN' -> -", sandbox.ipoFmt("NaN") === "-");
check("NaN(number) -> -", sandbox.ipoFmt(NaN) === "-");
check("正常数透传", sandbox.ipoFmt(500) === 500);
check("带单位", sandbox.ipoFmt(500, "亿") === "500亿");
check("固定两位小数", sandbox.ipoNumFixed(1052.5519348, 2) === "1052.55");

console.log("== B. ipoShdRatioPct (股东配售率 = 总配售张数/(规模亿×1e6)×100%) ==");
// 浦发：shd_ration_size=263622080, issue_size=500 -> 52.72%
check("浦发 52.72%", sandbox.ipoShdRatioPct({ shd_ration_size: 263622080, issue_size: 500 }) === "52.72%",
      sandbox.ipoShdRatioPct({ shd_ration_size: 263622080, issue_size: 500 }));
check("缺 shd_ration_size -> -", sandbox.ipoShdRatioPct({ issue_size: 500 }) === "-");
check("issue_size=0 -> -", sandbox.ipoShdRatioPct({ shd_ration_size: 100, issue_size: 0 }) === "-");

console.log("== C. ipoShdShares (配售10张股数 = round(1000/每股配售)) ==");
check("浦发 587", sandbox.ipoShdShares({ shd_ration_ratio: 1.703 }) === "587",
      sandbox.ipoShdShares({ shd_ration_ratio: 1.703 }));
check("每股配售=0 -> -", sandbox.ipoShdShares({ shd_ration_ratio: 0 }) === "-");
check("缺失 -> -", sandbox.ipoShdShares({}) === "-");

console.log("== D. 方案进展 / 进展公告日（绝不用未来发行结果公告日） ==");
// 今日 2026-07-15
const today = "2026-07-15";
sandbox._ipoTodayStr = () => today;

// D1 已上市 -> 上市日
let it1 = { listing_date: "2026-07-10" };
check("已上市->上市日", sandbox.ipoCurrentStage(it1).indexOf("上市日") >= 0);
check("已上市->日期", sandbox.ipoProgressDate(it1) === "2026-07-10");

// D2 申购日=今天 -> 申购日
let it2 = { onl_date: "2026-07-15", ann_date: "2026-07-14" };
check("申购日=今天->申购日", sandbox.ipoCurrentStage(it2).indexOf("申购日") >= 0);

// D3 申购日未来 + 发行公告日存在 -> 申购日（按用户拍板：申购日未到也显示"申购日"，不与发行公告混淆）
let it3 = { onl_date: "2026-07-17", ann_date: "2026-07-15" };
check("申购日未来->申购日", sandbox.ipoCurrentStage(it3).indexOf("申购日") >= 0);
check("进展公告日=申购日(非发行公告日)", sandbox.ipoProgressDate(it3) === "2026-07-17");

// D4 关键回归：res_ann_date 是未来(7/21)但 onl_date=今天 -> 必须显示 申购日，不得显示发行结果公告日
let it4 = { onl_date: "2026-07-15", res_ann_date: "2026-07-21" };
check("res_ann_date未来不污染进展", sandbox.ipoCurrentStage(it4).indexOf("发行结果公告") === -1);
check("res_ann_date未来->申购日", sandbox.ipoCurrentStage(it4).indexOf("申购日") >= 0);

// D5 发行结果公告已出(<=今天) -> ipoAnnounced=true；未来 -> false
check("结果公告已出=true", sandbox.ipoAnnounced({ res_ann_date: "2026-07-15" }) === true);
check("结果公告未来=false", sandbox.ipoAnnounced({ res_ann_date: "2026-07-21" }) === false);
check("无结果公告=false", sandbox.ipoAnnounced({}) === false);

console.log("== E. 打新建议与日历日期一致性 ==");
const adviceMd = "## 📋 结论\n\n**上市**\n- 测试转债-深市（150元左右）";
const currentCalendar = [{ date: "2026-08-18", apply_stocks: [], apply_bonds: [], list_stocks: [], list_bonds: [{ code: "123456", name: "测试转债" }] }];
check("日报日期与日历一致时显示建议", sandbox.ipoRenderAdvice(adviceMd, { reportDate: "20260818", calendar: currentCalendar }).indexOf("测试转债") >= 0);
check("日报落后日历时隐藏旧建议", sandbox.ipoRenderAdvice(adviceMd, { reportDate: "20260817", calendar: currentCalendar }).indexOf("旧建议已隐藏") >= 0);
const bondAdviceSummary = { list_bonds: [{ code: '113123', name: '测试转债' }], list_stocks: [{ code: '600123', name: '测试新股' }] };
const bondAdviceContext = { reportDate: '20260818', summary: bondAdviceSummary };
const bondAdviceLabel = (line, group = '上市') => sandbox.ipoRenderAdvice('## 📋 结论\n\n**' + group + '**\n- ' + line, bondAdviceContext);
check('转债上市建议补齐已生成日报的预计上市价格文案', bondAdviceLabel('测试转债-沪市主板（140元左右）').includes('（预计上市价格140元左右）'));
check('预计价格文案保留风险和妖债标记', bondAdviceLabel('测试转债-沪市主板（🔥 妖债，105元左右，注意破发风险）').includes('妖债，预计上市价格105元左右，注意破发风险'));
check('完整预计价格及无法估算的文案保持原状', bondAdviceLabel('测试转债-沪市主板（预计上市价格140元左右）').includes('（预计上市价格140元左右）') && bondAdviceLabel('测试转债-沪市主板（数据不足）').includes('（数据不足）'));
check('新股金额与申购建议不补转债预计价格文案', !bondAdviceLabel('测试新股-沪市主板（140元左右）').includes('预计上市价格') && !bondAdviceLabel('测试转债-沪市主板（140元左右）', '打新').includes('预计上市价格'));
const legacyAdviceMd = "## 📋 结论\n\n**打新**\n- 中塑股份-创业板（顶格申购）\n- 科创测试-科创板（可以申购）";
const legacySummary = {
  apply_stocks: [
    { code: "301001", name: "中塑股份" },
    { code: "688001", name: "科创测试" }
  ], apply_bonds: [], list_stocks: [], list_bonds: []
};
const legacyAdviceHtml = sandbox.ipoRenderAdvice(legacyAdviceMd, { reportDate: "20260818", summary: legacySummary });
check("旧创业板文案补齐深市", legacyAdviceHtml.indexOf("中塑股份-深市创业板") >= 0);
check("旧科创板文案补齐沪市", legacyAdviceHtml.indexOf("科创测试-沪市科创板") >= 0);
const verboseAdviceMd = "## 📋 结论\n\n**上市**\n- 测试新股-创业板（预计首日涨幅约100%，预计首日单签收益9千元，可能区间40%～160%（上市前版））";
const verboseAdviceHtml = sandbox.ipoRenderAdvice(verboseAdviceMd, {
  reportDate: "20260818",
  summary: { apply_stocks: [], apply_bonds: [], list_stocks: [{ code: "301002", name: "测试新股" }], list_bonds: [] }
});
check("旧日报建议隐藏涨幅区间和预测版本",
  verboseAdviceHtml.indexOf("预计首日单签收益9千元") >= 0
  && verboseAdviceHtml.indexOf("可能区间") === -1
  && verboseAdviceHtml.indexOf("上市前版") === -1);

const emptyAdviceMd = "## 📋 结论\n\n---\n## 一、明日可申购\n\n> 明日无可申购的新股或新债。";
const emptySummary = { apply_stocks: [], apply_bonds: [], list_stocks: [], list_bonds: [] };
sandbox._ipoTodayStr = () => "2026-08-27";
check("最新空日报明确提示无打新建议",
  sandbox.ipoRenderAdvice(emptyAdviceMd, {
    reportDate: "20260828", calendar: [], summary: emptySummary
  }).indexOf("2026-08-28 没有打新建议的股和债") >= 0);
check("旧空日报仍隐藏",
  sandbox.ipoRenderAdvice(emptyAdviceMd, {
    reportDate: "20260819", calendar: [], summary: emptySummary
  }).indexOf("旧建议已隐藏") >= 0);
check("沪市主板标签完整", sandbox.ipoBoard("600000", "新股") === "沪市主板");
check("深市主板标签完整", sandbox.ipoBoard("000001", "新股") === "深市主板");

console.log("== F. 新股历史预测涨幅详情入口 ==");
const predictionLink = sandbox.ipoStockPredictionCell({
  has_prediction: true, pred_return: 196.69, security_code: "301697"
});
check("预测涨幅链接到对应打新详情", predictionLink.indexOf("ipo-report.html?code=301697") >= 0);
check("预测涨幅保留显示值", predictionLink.indexOf("+196.69%") >= 0);
check("详情链接新窗口打开", predictionLink.indexOf('target="_blank"') >= 0);
check("无预测时不生成详情链接", sandbox.ipoStockPredictionCell({
  has_prediction: false, security_code: "301697"
}) === "无历史预测");

console.log("== G. 中签率显示（零占位不显示为 0） ==");
// 中签率不可能为 0，数据源的 0 只是"尚未公布"的占位，不能显示成"万分之 0"。
check("零占位 -> 待补全", sandbox.ipoWanfenCell(0) === "<span>待补全</span>", sandbox.ipoWanfenCell(0));
check("字符串零 -> 待补全", sandbox.ipoWanfenCell("0") === "<span>待补全</span>", sandbox.ipoWanfenCell("0"));
check("缺失 -> -", sandbox.ipoWanfenCell(null) === "<span>-</span>", sandbox.ipoWanfenCell(null));
check("真值转万分之", sandbox.ipoWanfenCell(0.0164632) === "<span>1.646</span>", sandbox.ipoWanfenCell(0.0164632));
check("表格列零占位 -> 待补全", sandbox.ipoPending(0, sandbox.ipoWanfenCell) === "<span>待补全</span>",
      sandbox.ipoPending(0, sandbox.ipoWanfenCell));
check("表格列缺失 -> 待补全", sandbox.ipoPending(null, sandbox.ipoWanfenCell) === "<span>待补全</span>",
      sandbox.ipoPending(null, sandbox.ipoWanfenCell));

console.log("\n===== 前端结果汇总 =====");
console.log("PASS=%d  FAIL=%d", PASS, FAIL);
console.log(FAIL === 0 ? "OK" : "HAS_ISSUES");
process.exit(FAIL === 0 ? 0 : 1);

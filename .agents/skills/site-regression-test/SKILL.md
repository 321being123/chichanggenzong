---
name: site-regression-test
description: "存在小站（portfolio-server）新增功能、修复缺陷或处理线上反馈编写回归测试用例与选测时必须调用：强制走真实跨层接缝、毒性边界夹具与红绿破坏性验证，避免低级 Bug 漏网。纯文档修订、纯只读答疑或无需改测试的部署回写不要用本技能。"
---

# 存在小站回归测试用例设计规范（多 Agent 强制标准）

适用：所有协作 Agent（Codex、WorkBuddy、Antigravity 等）在 `portfolio-server` 开发新功能、修复 Bug、处理线上反馈或补充回归覆盖时统一调用。
不适用：纯文档/规则微调、只读排查答疑、不改代码与测试的发布回写（发布走 `site-release-closeout`，文档收尾走 `site-doc-handoff`）。

## 1. 为什么必须遵守本规范（近期线上漏网根因）

全量 400+ 测试全绿仍放过低级 Bug，根源集中在 **6 类伪回归反模式**（参考 GitHub `goldbergyoni/javascript-testing-best-practices`、`testing-library/user-event`、`mswjs/msw` 与 SQLite/Hypothesis 工程准则）：

1. **源码正则伪测试（Grep-as-a-Test）**：用 `fs.readFileSync` + 正则搜字符串充当功能回归，代码从未运行（如 `#190` 漏检 `Number(accountId)` 变 `NaN`）。
2. **手造内部假桩（Invented Internal Seam）**：手写假对象替身内部模块，与真实上游返回结构脱节（如 `#188` 假桩写成 `states.CN`，真实返回 `states.markets.CN` 导致实时链路全废；PG `Date` 被假桩写成字符串）。
3. **跨层序列化断层（Broken Client↔Route Wire）**：前端测假 `siteApi`、后端手写 `fetch(JSON.stringify)`，漏掉 `client.js` 方法缺失或裸对象未序列化（`#200` `siteApi.patch`、`87278c09`）。
4. **跳过真实浏览器事件序列（Direct Handler Call）**：直接调函数或只发 `change`，未模拟用户点击 `<select>` 先触发 `mousedown → focus → click` 再触发 `change`（`#197` 点击下拉框即重绘收回）。
5. **只测正向存在、不测负向收口（Missing Negative Post-Conditions）**：只断言渲染出数据，未断言「正在读取…」清空、`[hidden]` 未被 `display:flex/grid` 覆盖、动态 `data-act` 可解析、可见文本不含 `[object HTMLDivElement]`/`[object Object]`（`#195`、`#205`、`#217`、`securityHubCloseRules`）。
6. **玩具数字 ID 与单层量纲自嗨（Toy IDs & Isolated Scale）**：夹具用 `'1'`/`100` 掩盖 64 位十六进制 ID 转型失败；单测直接喂缩放后数值，漏掉跨层二次 `×100` / `÷100`（`#120`、`FIX-28`）。
7. **用后端 API 预造数据跳过 UI 主创建入口 + 假桩吞掉共享弹窗契约（Skipped UI Creation Flow & Mocked Shared UI）**：测试和脚本直接调后端 API 种好数据、从不点击「`+ 新建…`」UI 按钮，且用空桩 `() => {}` 替代 `public/shared/dialog.js`（`projectModal`）或 `public/js/admin.js`（`openAdminModal`），导致 `#217`（向 `openAdminModal` 误传 DOM 节点与数组变成 `[object HTMLDivElement]` / `[object Object]`）与 `projectModal({ content })` 弹窗空白上线后一用即坏。

## 2. 强制调用底座：`server/test/helpers/regression-harness.js`

编写前后端接缝、DOM 交互或边界回归时，优先直接 `require('./helpers/regression-harness')` 复用标准能力，禁止手写残缺替身：

```js
const {
  TOXIC_FIXTURES,              // 64位十六进制ID、超53位数字串、跨UTC日界PG Date、A/H同形重名、量纲金丝雀
  withExpressBridge,           // 零泄漏内存HTTP桥：真实 client.js (siteApi) ↔ 真实 Express 路由/JSON解析
  bootFrontendEnv,             // 按真实 HTML <link>/<script> 顺序挂载 JSDOM，捕获漏引脚本与未捕获错误
  userEvents,                  // click / selectOption(先click验不销毁再change) / typeInput / submitForm
  assertSettledUI,             // 负向收口断言：加载文案清空、[hidden] 计算样式 === 'none'、零运行期错误
  assertProducerConsumerShape, // 校验测试替身与真实上游生产者输出结构+类型完全同构
} = require('./helpers/regression-harness');
```

## 3. 七条回归用例设计硬规则（必检清单）

1. **接缝贯通与站内共享 UI 零假桩（Testing Diamond · 只在外部边界替身）**
   - 涉及前端请求后端接口：必须用 `withExpressBridge` + `bootFrontendEnv` 让**真实 `public/js/api/client.js`（`window.siteApi`）**向**真实 Express Router** 发请求，禁止在用例里手写 `window.siteApi = { get: ... }` 绕过 `client.js`，只允许在最外层替换第三方 API（理杏仁/腾讯/Tushare）、SMTP 或时钟。
   - **站内共享 UI 底座零假桩**：凡调用 `public/shared/dialog.js`（`projectModal`）、`public/js/admin.js`（`openAdminModal`）、`access-policy.js`、`navigation.js`、`mobile-ui.js` 等站内共享底座，用例必须挂载真实脚本或真实签名实现，**严禁用 `() => {}` 空桩吞掉参数错配**（并受 `scripts/check-regression-quality.js` 的 `SHARED_MODAL_CONTRACT` 静态门禁强制校验）。
   - 涉及服务间调用：优先直接调用真实上游函数；确需替身重型查询时，先用 `assertProducerConsumerShape(realOutput, stubSample)` 锁死嵌套结构与 `Date`/`null` 类型。
2. **禁止新增纯 `fs.readFileSync` 源码正则回归**
   - 新增或修改业务功能/Bug 修复的测试文件，必须包含**真实运行态调用**（函数/服务/路由/JSDOM 行为断言），由 `scripts/check-regression-quality.js` 自动门禁拦截纯文本正则充数。静态门禁规则统一归入既有专用架构/设计系统守卫测试，不冒充业务回归。
3. **强制注入毒性边界夹具（Toxic Fixtures）**
   - 凡涉及账户/主体/批次标识，必须至少覆盖一次 `TOXIC_FIXTURES.HEX64_ACCOUNT_ID`（首字符为字母的 64 位十六进制串，`Number()` 必得 `NaN`）；
   - 凡涉及数据库时间回读或上海日界，必须覆盖 `Date` 实例（`TOXIC_FIXTURES.PG_TIMESTAMPTZ_CROSS_UTC_DAY()`）而非仅传 `'YYYY-MM-DD'` 字符串；
   - 凡涉及市场/代码消歧或金额百分比展示，必须覆盖 `HOMOMORPHIC_CODES`（`00700.HK` vs `000700.SZ`、重名 A/H 股）、`0` vs `null` 及 `UNIT_CANARIES` 量纲合理区间（如股息率 `0.0325` → `'3.25%'`、剩余规模原始元 `390640334.60` → `'3.91亿'`、市值 `7197000000` → `'71.97亿'`、负市盈率 `-2630.91`，严防夹具提前替业务代码换算单位）。
   - 新增线上 Bug 沉淀为永久回归时，先在未修复态验证必红；确需在修复分支合入前纳入主线追踪的已知缺陷，登记至 `server/test/fixtures/known-open-defects.json`（只减不增），通过 `server/test/lib/businessCoverage.js` 的 `createSuiteTracker` 执行真实严格断言并在 `data/test-evidence/business-coverage.json` 留痕；修复分支合入验收时设置 `STRICT_KNOWN_DEFECTS=1` 转硬失败验证。
4. **UI 真实事件序列与负向后置状态收口**
   - 操作 `<select>`、`<input>`、`<form>` 或 `[data-act]` 控件时，使用 `userEvents.selectOption / click / typeInput / submitForm`，验证点击展开 `<select>` 不会提前触发重绘或丢失选中值；
   - 异步渲染结束后调用 `assertSettledUI(env, { statusSelectors })`，同时验证正向结果渲染与**负向收口**（加载提示已隐藏、按钮解除忙碌态、`[hidden]` 元素计算样式为 `none`、可见 DOM 不含 `[object ...]` 非法序列化文本、新渲染的 `data-act` 在 `window` 可解析）。
5. **红绿破坏性验证（Red-Green Fault Injection）与同类横扫**
   - 每个 Bug 回归写完后，必须验证「若撤回本次关键修复（或注入原故障条件），新断言**必红**；恢复修复后**全绿**」，把红绿证据记入任务卡；
   - 按 `AGENTS.md` 第 4 节，从单点问题反查全站同类组件/接口/SQL，能升级为全局契约守卫（如 `server/test/frontend-backend-seam-contracts.test.js`、`scripts/check-regression-quality.js`）的直接纳入常驻守卫。
6. **按 UI 入口清单设计用例 + 空白态纯 UI 主闭环（禁止 API 造数掩盖创建入口坏死）**
   - 设计前端/全栈用例前，必须先盘点本次新增或改动页面的**全部用户可见交互入口**（按钮、`data-*-act`、表单、弹窗），逐项映射到用例；
   - 核心业务的第一条主路径测试必须从**空白状态**出发，**全程通过点击 UI 按钮、打开弹窗、填写表单、提交保存走通创建 → 消费闭环**，禁止在主路径用例里用后端 API 预造数据跳过 UI 创建入口（仅非核心异常/分支用例允许用 API 准备前置夹具）。
7. **新一级栏目与新后台模块上线前必过空白态真实浏览器走查**
   - 凡新增主站一级栏目或后台新菜单模块，首版合入发布前必须在隔离迁移库上用真实浏览器（Chromium/Edge）以空白态实际点击走通一次核心「创建 → 发布 → 消费/交互」主路径，确认弹窗、表单、编辑器、桌面/移动端导航显隐与零控制台报错，不再把“低性能模式未跑浏览器”当作跳过新功能首版真实点按的理由。

## 4. 兼顾全量速度的测试分层与收尾纪律（防拖慢 `test:all`）

1. **优先写零数据库的纯接缝/组件测试，并保持无外部副作用**：
   - 不依赖真实 PostgreSQL 与共享 `data/` 写入的测试（纯领域算子、JSDOM + `withExpressBridge` 路由契约、静态契约守卫）在 `server/test/run-all.js` 的并行纯测阶段高速并发运行；严禁在此类测试顶层无意义 `require('../db')` 触发数据库连接。
2. **真库集成测试严禁空挂连接池与重复全表扫描**：
   - 需要临时空库迁移的测试一律调用 `server/test/helpers/migrated-database.js` 的 `createMigratedDatabase`（在全量中毫秒级克隆 `TEST_SCHEMA_TEMPLATE`，严禁手写裸 `CREATE DATABASE` 重跑两百多个迁移）；
   - 在共享隔离库 `portfolio_test`（含百万级历史样本）验证业务规则时，查询与夹具尽量限定目标 `codes` / `instrumentIds` / 近窗口日期并在外层事务 `ROLLBACK` 或 `finally` 精准清理；测试结束前关闭临时 HTTP `server`（优先用 `withExpressBridge`），禁止写无必要的秒级硬 `sleep`。
3. **执行入口与门禁校验**：
   - 开发阶段按 `docs/生产部署流程.md`「测试分级与全量结果复用」运行：`npm.cmd run test:file -- server/test/<目标测试>.test.js` 及 `node scripts/check-regression-quality.js`、`npm.cmd run check:knowledge`；
   - 涉及前端源码（`public/js/`、`public/shared/`、`public/css/`）修改时，同步运行 `npm.cmd run build:frontend` 保持构建产物一致。

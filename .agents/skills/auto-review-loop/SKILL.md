---
name: auto-review-loop
description: "存在小站（portfolio-server）跨模型自动执行与核查验收闭环：按当前执行模型自动配对高一档验收官（Neon High → Carbon High；Helium High / Hydrogen High → Neon High），双模型均强制 High 推理，复用 delivery-acceptance 与 site-regression-test 核查，发现问题自动修复再复验，最多验收 2 轮。适用于实质性代码开发、重构、缺陷修复或专项方案落地，以及显式调用 /auto-review-loop。纯问答、只读排查、单行文案/注释微调、仅查数据或用户明确跳过自动验收时不要用本技能。"
---

# 跨模型自动执行与核查验收闭环（最多 2 轮 · 双 High）

本技能明确授权调用 Antigravity 原生 `swarm` 工具进行跨模型协同，目标是在同一任务内自动完成「执行 → 验收 → 修复 → 复验 →（若仍有问题）收尾修复后结束」，**最多验收 2 轮**，且**执行与验收双侧均为 `High` 推理档位**。

## 0. 适用边界与防递归红线

- **防递归铁律（最高优先级）**：若当前会话本身就是 `swarm` 拉起的 `verifier` 或任意 worker，**严禁**再次激活本技能或嵌套创建新 `verifier`。
- **宿主兼容**：仅在具备 `swarm` 工具的 Antigravity 会话中启用；若当前宿主无 `swarm` 工具，跳过跨模型拉起，改由常规 `.agents/skills/delivery-acceptance/SKILL.md` 或人工核查。
- **不触发的豁免场景**：纯问答、只读排查、单行文案/注释微调、仅查数据或用户明确说明「跳过自动验收」时，不启动本闭环。

## 1. 识别当前执行模型并锁定双 High 配对

执行验收前（或任务启动时），按以下顺序动态识别模型，**严禁硬编码猜测模型字符串，严禁私自降级替代**：

1. 调用 `swarm(action="models", all=true)` 获取当前账号完整可用模型列表；调用 `swarm(action="status")` 查看当前协调者（`coordinator`）运行的模型（若尚未初始化 swarm 导致无记录，可先调用 `swarm(action="title", title="自动验收闭环")` 后再查一次 `swarm(action="status")`）。
2. 按不区分大小写匹配当前执行模型，查表确定验收模型：

| 当前执行模型（协调者） | 自动绑定的验收模型（`verifier`） | 使用场景 |
| --- | --- | --- |
| 命中 `Neon`（如 `Gemini Neon (High)`） | 从 `models(all=true)` 精确匹配含 **`Carbon`** 且推理档位为 **`High`** 的模型 | 高配档（20X） |
| 命中 `Helium`（如 `Gemini Helium (High)`） | 从 `models(all=true)` 精确匹配含 **`Neon`** 且推理档位为 **`High`** 的模型 | 常规档（Helium 执行） |
| 命中 `Hydrogen` / `Hyd`（如 `Gemini Hydrogen (High)`） | 从 `models(all=true)` 精确匹配含 **`Neon`** 且推理档位为 **`High`** 的模型 | 降档省额度 |
| 其他模型（如已是 `Carbon`、Flash 等）或无法识别 | **停止并向用户确认**：明确汇报检测到的当前模型，询问应指定哪个模型验收或是否跳过 | 防呆保护 |

3. **双 `High` 推理硬校验**：
   - **执行侧**：若当前执行模型命中 `Neon`、`Helium` 或 `Hydrogen` 但推理档位不是 `High`（如 `Low` / `Medium`），先在 `models(all=true)` 中匹配同系列 `(High)` 精确名，说明原因后调用 `swarm(action="model", model="<对应执行模型 High 精确名>")` 切至 `High`；若宿主不允许自切，则先提醒用户在界面切到 `High` 后继续。
   - **验收侧**：拉起 `verifier` 时必须传入 `models(all=true)` 中明确为 `High` 档位的精确模型名/显示名（注意区分 `High` 与 `Low` / `Medium` / `xHigh`）。若目标验收模型或 `High` 档位不可用，立即停止并告知用户，**严禁降级成其他模型顶替**。
4. 在进度说明中明确声明本轮组合（如：`当前执行：Neon (High) → 自动验收：Carbon (High)`、`当前执行：Helium (High) → 自动验收：Neon (High)` 或 `当前执行：Hydrogen (High) → 自动验收：Neon (High)`）。

## 2. 自动闭环状态机（严格上限：2 轮验收）

### 阶段 1：初始执行（主对话）
1. 按仓库 `AGENTS.md`、`docs/知识索引.md`、`governance/knowledge-map.json` 和任务要求完成开发、重构、缺陷修复或方案撰写。
2. 亲自运行受影响范围的定向验证（Windows 一律使用 `npm.cmd`）：
   - 若改动 `public/` 前端源码，先执行 `npm.cmd run build:frontend`；
   - 按 `.agents/skills/site-regression-test/SKILL.md` 走真实跨层接缝运行受影响回归（`npm.cmd run test:file -- server/test/xxx.test.js`，必要时按 `deploy/本地验证交接文档.md` 核实本机 PostgreSQL `D:\pgsql` 或 `E:\pgsql`）；
   - 运行四项秒级门禁：`npm.cmd run check:guards`、`npm.cmd run check:regression`、`npm.cmd run check:date`、`npm.cmd run check:knowledge`；
   - 整理「变更文件清单 + 规则 SHA + 实测输出 + 未验边界」。

### 阶段 2：第 1 轮验收（拉起只读 `verifier`）
1. 调用 `swarm(action="add", name="verifier", model="<目标验收模型 High 精确名>", workspace="inherit", brief=...)` 启动验收官。
2. `brief` 必须包含以下完整约束：
   - 先阅读 `.agents/skills/delivery-acceptance/SKILL.md` 与 `.agents/skills/site-regression-test/SKILL.md`，严格按「首轮：按交付合同覆盖全链路」执行核查；
   - **只读原则**：严禁修改任何业务源码、测试或文档；严禁提交 Git、部署或写入生产数据；允许在隔离库（`portfolio_test`）下运行受影响的只读/定向测试（`npm.cmd run test:file -- ...`）与四项门禁（`check:guards`、`check:regression`、`check:date`、`check:knowledge`）；
   - **防递归**：严禁再次调用 `auto-review-loop` 或拉起其他 worker；
   - 附上本次任务目标、变更文件清单、规则 SHA、红绿验证记录与主对话自测摘要；
   - 要求回复末尾必须输出标准判定行：`VERDICT: PASS`（无阻断项）或 `VERDICT: FAIL`（存在阻断项），并附带完整验收矩阵（场景 ID `A-01`...）及带编号（`F-01`...）的阻断问题清单。
3. 收到首轮验收结果后分流：
   - **`VERDICT: PASS`** → 调用 `swarm(action="kill", name="verifier")` → 输出完整交付总结与首轮验收矩阵，**结束（共验收 1 轮）**。
   - **`VERDICT: FAIL`** → 进入阶段 3。

### 阶段 3：第 1 轮修复（主对话）
1. 针对 `verifier` 报告的全部阻断问题逐项修复，并按 `AGENTS.md` 第 4 节执行同类对象、同类入口和同类数据的全局收敛排查。
2. 若改动 `public/` 源码则重新执行 `npm.cmd run build:frontend`；重跑受影响定向回归与 `check:guards`、`check:regression`、`check:date`、`check:knowledge`，取得新鲜通过证据。

### 阶段 4：第 2 轮验收（复用同一 `verifier`）
1. 在协同消息板 `@verifier` 唤醒处于 `waiting` 状态的原验收官（保留首轮上下文与矩阵），告知本轮修复摘要、变更文件清单及最新测试输出。
2. 要求其按 `.agents/skills/delivery-acceptance/SKILL.md`「按矩阵集中复验」逐项核查原失败项、相邻边界反例及受影响的已通过行，并在回复末尾再次输出 `VERDICT: PASS` 或 `VERDICT: FAIL` 及复验矩阵（逐项标注 `已关闭` / `仍阻断` / `新发现` / `待验`）。
3. 收到第 2 轮验收结果后分流：
   - **`VERDICT: PASS`** → 调用 `swarm(action="kill", name="verifier")` → 输出完整交付总结与两轮验收矩阵，**结束（共验收 2 轮）**。
   - **`VERDICT: FAIL`** → 进入阶段 5。

### 阶段 5：收尾修复并硬终止（严禁第 3 轮验收）
1. **先调用 `swarm(action="kill", name="verifier")` 关闭验收官**（硬性封顶 2 轮验收，**严禁发起第 3 轮验收**）。
2. 由主对话完成第 2 轮验收检出的剩余阻断问题修复，并重跑受影响定向回归与四项门禁（`check:guards`、`check:regression`、`check:date`、`check:knowledge`）。
3. 结束流程并向用户交付最终汇总，必须明确列出：
   - 本次执行的模型组合（执行模型 + 验收模型，均为 `High`）；
   - 第 1 轮与第 2 轮验收矩阵；
   - 收尾修复的改动清单与最终验证输出；
   - 显式提示：**「已达到最多 2 轮验收上限，第 2 轮发现的问题已修复并完成最终验证，未再发起第 3 轮复验。」**

## 3. 容错与资源清理约束

- **兜底判定**：若验收官未严格输出 `VERDICT:` 行，但正文中存在未关闭的阻断项，一律按 `VERDICT: FAIL` 处理；若明确无阻断项且结论为通过，按 `VERDICT: PASS` 处理。
- **配额或错误止损**：若 `verifier` 因配额耗尽、限流或异常中断，立即报告用户并停止，**不得悄悄改用其他低档模型继续**。
- **必清 worker**：任何正常完成或异常退出的路径，只要曾创建 `verifier`，结束前都必须调用 `swarm(action="kill", name="verifier")` 清理。
- **独立开发与发布边界**：本闭环只覆盖开发阶段的定向验证与独立验收；统一发布前的最终整合树 `npm.cmd run test:all`、版本定版、推送与生产部署仍按 `docs/生产部署流程.md` 单独执行。

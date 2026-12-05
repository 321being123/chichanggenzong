---
name: md-editor-upstream
description: "存在小站（portfolio-server）收到涉及 Markdown 编辑器、所见即所得、分屏预览、斜杠菜单、公式渲染、第三方视频嵌入或阅读渲染的反馈、Bug 或样式调整时必须调用：先区分上游内核与本站业务壳子，内核问题一律回 D:\\Users\\cunzaimarkdown 修复并同步产物，严禁手改 public/vendor/cunzaimarkdown/。"
---

# 存在小站 Markdown 编辑器上游修复与同步

适用：存在小站中任何涉及 `cunzaimarkdown` 编辑器内核或安全阅读渲染的 Bug、线上反馈、样式微调与功能升级。

不适用：与 Markdown 编辑器无关的常规业务开发或纯生产部署（发布请用 `site-release-closeout`）。

## 权威上游

- 上游仓库与唯一 Skill 正文：`D:\Users\cunzaimarkdown\.agents\skills\md-editor-upstream\SKILL.md`（GitHub：`https://github.com/321being123/cunzaimarkdown`）。
- 本仓库门禁校验：`scripts/check-knowledge.js` 强制核对 `public/vendor/cunzaimarkdown/manifest.json` 的 SHA256，严禁手改 `public/vendor/cunzaimarkdown/` 下任何产物。

## 执行步骤

1. **读取上游权威流程**：先读 `D:\Users\cunzaimarkdown\.agents\skills\md-editor-upstream\SKILL.md`，并核对本仓 `AGENTS.md` 与 `docs/技术架构.md` 第 9.5 节。
2. **分诊归属**：
   - **上游内核**（编辑/光标/IME/往返保真/斜杠菜单/工具栏/视频白名单与门面/XSS 净化/代码复制/灯箱/原生 PDF 打印/通用样式）：在 `D:\Users\cunzaimarkdown` 修复、补回归单测、递增版本并运行 `npm.cmd run verify`；
   - **存在小站业务壳子**（受控附件鉴权与落盘、外链转存、`b23.tv` 短链解析、文章幂等与 `revision` 乐观锁、`projectModal` 桥接、投研 Callout/标签词典）：在存在小站本任务 worktree 内处理。
3. **同步并验证存在小站**：
   - 上游改完后执行 `npm.cmd run sync:site -- --target "<当前任务持有的 portfolio-server 目录或 worktree>"`；
   - 在本 worktree 运行受影响关联回归与 `npm.cmd run check:knowledge` 确认 SHA256 门禁通过。
4. **交接提醒**：明确交代上游版本变化（`v旧 → v新`）与提交 SHA，并提醒拆书帮（`chaishubang`）当前版本是否需要下次迭代顺手同步。

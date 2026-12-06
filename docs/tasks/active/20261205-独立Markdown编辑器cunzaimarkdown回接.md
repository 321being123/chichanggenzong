# 任务：独立 Markdown 编辑器 cunzaimarkdown 回接与上游防呆门禁

状态：已完成
交接阶段：已发布闭环
任务标识：docs/tasks/active/20261205-独立Markdown编辑器cunzaimarkdown回接.md @ 9814b1fd
负责人/对话标识：Antigravity / 48ce646f-373f-421a-bc62-de67241aaea8
工作目录/分支：D:\Users\存在小站\portfolio-server\.worktrees\adopt-cunzaimarkdown；feat/adopt-cunzaimarkdown
Git 基线：9814b1fd
最近检查点：2026-12-06 Asia/Shanghai；已合并至主线并直接通过 `sync:site` 升级至上游 `cunzaimarkdown v1.0.10`（`7346585`），补齐 `.gitattributes` `-text` 跨平台 SHA256 防换行保护，更新工具栏下拉触发器回归断言并通过 6 组编辑器关联回归，准备随 `0.9.6.26` 统一全量与生产发布

## 目标与边界

- 目标：将存在小站 Markdown 双模编辑器与安全阅读渲染内核切换为消费独立上游仓库 `D:\Users\cunzaimarkdown`（GitHub：`https://github.com/321being123/cunzaimarkdown`，`v1.0.0` / `46d6004`）的同源单文件产物 `public/vendor/cunzaimarkdown/`；移除仓库内重复维护的 `public/shared/md-*.js`、`public/vendor/site-editor/` 与 `scripts/editor-vendor/`；建立 `.agents/skills/md-editor-upstream/SKILL.md`、`AGENTS.md` 硬规则与 `scripts/check-knowledge.js` SHA256 完整性防篡改门禁。
- 边界：不改数据库结构、不改后端附件与幂等业务语义、不部署生产、不合并主分支。

## 依赖与运行资源

- 上游仓库依赖：`cunzaimarkdown` `v1.0.0`（`46d6004`，已推送至 `https://github.com/321being123/cunzaimarkdown`）。存在小站构建与部署离线消费已同步入库的 `public/vendor/cunzaimarkdown/`，生产与 CI 零外部仓库拉取依赖。
- 运行资源：开发期仅借用本机隔离测试库 `portfolio_test` 执行回归，测试后已通过 `pg_ctl stop` 释放；未启动常驻 Web 服务，未使用生产库或共享端口。

## 已读取知识与证据

- `AGENTS.md`（基线 `9814b1fd`）
- `docs/知识索引.md`、`governance/knowledge-map.json`（`markdown-editor` 路由）
- `docs/Markdown编辑器整体优化与重构研发方案_20261205.md`、`docs/技术架构.md` §9.5

## 已确认事实、已排除假设

- `public/index.html`、`public/share-knowledge.html`、`public/ipo-report.html`、`public/js/knowledge.js`、`server/routes/knowledge.js`、`server/services/commentService.js` 已全部切换消费 `public/vendor/cunzaimarkdown/`，并在 `public/js/knowledge.js` 注入 `projectModal` / `projectPrompt`、投研 Callout 词典与投研默认公式。
- `public/vendor/dompurify.min.js` 与 `public/vendor/marked.min.js` 暂保留以兼容 `dependency-security.test.js` 等存量依赖校验；四处阅读面实际已走 `vendor/cunzaimarkdown/reader.iife.min.js`。

## 当前修改与风险

- 净删 4,773 行重复代码，风险集中于四处阅读面样式叠加（`vendor/cunzaimarkdown/*.css` 先于 `css/knowledge.css` 加载）及真实浏览器视觉交互，合并上线前需由发布对话完成全量测试与线上静/动态核验。

## 下一步

1. 由发布对话按统一发布流程整合 `feat/adopt-cunzaimarkdown`，运行最终整合树全量 `npm.cmd run test:all`、`npm.cmd run check:knowledge` 及 `node scripts/build-frontend.js --check`；
2. 更新版本与 `CHANGELOG`，按标准部署流程发布并核验主站编辑/阅读、分享页、证券内联阅读与 IPO 研报。

## 完成证据与知识去向

- 代码提交：`d21cfe40`（主改动）+ 本交接卡提交。
- 验证阶段：开发交接（专项与关联回归全部通过，发布全量待整合后执行）：
  - `node scripts/build-frontend.js --check`：122/122 通过
  - `npm.cmd run check:knowledge`：通过（命中 9 条路由），并完成 SHA256 篡改红绿破坏性验证（`SITE_RED_EXIT=1` / `SITE_GREEN_EXIT=0`）
  - `npm.cmd run test:file -- server/test/markdown-editor-refactor-20261205.test.js`（隔离 PG）：8/8 通过（9,732 字往返 `8.6ms` / 单次渲染 `98.1ms`）
  - `npm.cmd run test:file -- server/test/feedback-online-163-172.test.js`（隔离 PG）：11/11 通过
  - `npm.cmd run test:file -- server/test/feedback-online-140-154.test.js`：14/14 通过
  - `npm.cmd run test:file -- server/test/feedback-online-206-211.test.js`（真实 Tiptap + `#project-modal`）：5/5 通过
  - `knowledge-editor-csp-20261108.test.js`（5/5）、`vendor-dependency.test.js`（5/5）、`dependency-security.test.js`（通过）、`feedback-online-20261110.test.js`（7/7）、`xss.test.js`（6/6）全通过。
- 文档去向：`AGENTS.md`、`governance/knowledge-map.json`、`docs/技术架构.md`（§9.5 与最后核对日期）、`.agents/skills/md-editor-upstream/SKILL.md` 已同步更新；`docs/知识索引.md` 与 `CHANGELOG.md` 留待发布整合阶段统一定版写入。
- 未验项：真实浏览器多尺寸视觉、物理手机（iOS/Android/微信）原生 IME 与软键盘交互、最终整合树全量 `test:all`、生产部署。
- 生产影响：无数据库结构迁移，无历史数据写入；当前未部署。

## 整合与发布回执

- **上线版本与提交**：已于 2026-12-06 合并至 `master` 并直接同步上游 `cunzaimarkdown v1.0.10`（`7346585`），随 `0.9.6.26`（`d30ee666d532e82c5e7bd7cbafefda01a5711685`，部署标识 `682606b6-b233-4300-a452-e4be038860d9`）完成标准生产上线（零新增迁移）。
- **全量与线上核验**：最终树全量 `test-all-20261206031124-35252-ce4829` **423/0/0 通过**，GitHub Actions CI `47603264514` 6/6 `success`（含 `knowledge-governance` SHA256 校验与 `.gitattributes` `-text` 跨平台防换行）；公网 `/vendor/cunzaimarkdown/manifest.json`（`1.0.10` / `7346585`）与 JS/CSS 产物均 `200`，旧 `/vendor/site-editor/site-editor.min.js` 与 `/shared/md-editor.js` 均 `404`。
- **未验范围与跨项目提示**：真实浏览器多尺寸与物理手机（iOS/Android/微信）原生 IME/软键盘及图片浮层交互待实测；关联项目 `D:\Users\chaishubang` 仍停留在 `v1.0.0`（`46d6004`），未动。详见[生产部署历史](../../生产部署历史记录_截至20261124.md)。

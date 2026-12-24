# Changelog

本项目版本变化遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [Unreleased]

## [1.5.0] - 2026-12-24

### 新增

- **统一 CLI 与 Headless Harness（Spec 009）**（`src/cli/`、`src/daemon/webRunner.ts`、`scripts/smokeCli.js`）：
  - 新增独立 CLI 入口 `src/cli/index.ts` → `out/cli/codehelm.js`（排除出 VSIX，扩展运行时 bundle 零增长）并声明 `bin: { "codehelm": "out/cli/codehelm.js" }`；
  - `codehelm web [--workspace .] [--open]`：一键启动本地三栏 Web Harness 工作台；
  - `codehelm run "<prompt>" [--plan|--dev] [--verify] [--json]`：终端无头流式执行 `realAgent`（同核复用沙箱、`.codehelm/harness.json`、`protectedPaths`、`hooks.json` 与 `verify_checks`，默认审慎模式 fail-closed 拦截写盘与未授权命令，`--plan` 纯只读规划，`--dev` 自动应用非受保护路径补丁，`--verify` 后置工程校验，`--json`/`--ndjson` 适配脚本与 CI）；
  - `codehelm doctor [--workspace .] [--json] [--offline]`：一键五维体检模型配置与在线连通性（全程密钥脱敏）、沙箱后端、Git Worktree、`harness.json` 与 `hooks.json` 合法性；新增 `npm run smoke:cli` 并纳入 CI 门禁。
- **双通道分发打包与 VSIX 体积治理**（`scripts/packageCli.js`、`.github/workflows/release.yml`、`docs/changelog-1.0-1.2.md`）：
  - 新增 `npm run package:cli` 打包独立 CLI + Web 分发包 `dist/codehelm-cli-<version>.tgz`（零源码/零 sourcemap 泄漏、内置清单自检），`release.yml` 打 tag 时同步随 GitHub Release 附带 VSIX 与 CLI tarball，并支持配置 `NPM_TOKEN` 后自动发布 npm；
  - 归档 v1.0–v1.2 历史变更至 `docs/changelog-1.0-1.2.md`，大幅释放 VSIX 体积预算，并将 `package.json` 仓库地址对齐至 `LSY456/CodeHelm`。

### 重构与质量加固

- **核心大模块零行为变更拆分与真浏览器 CDP 视觉冒烟**：将 `realAgent.ts`、`webBridge.ts`、`workbenchPanels.js` 拆分为职责单一的子模块（`toolSchemas.ts`/`toolDispatcher.ts`、`webSessionCoordinator.ts`/`webWorkspaceOps.ts`、`workbenchFileTree.js`/`workbenchOpsPanel.js`），并新增 `scripts/smokeBrowser.js`（`npm run smoke:browser`）验证三栏几何边界、IDE 文件树、命令面板与深浅主题。

## [1.4.0] - 2026-12-09

### 新增

- **并发多会话工作台与前后台流严格隔离（Spec 008）**（`src/daemon/webBridge.ts`、`src/webview/workbenchPanels.js`、`web/`）：
  - 新增 `web.sessions.list` / `create` / `switch` / `close` 并发协调器：并行新建会话不中断后台任务，后台会话事件不串流污染前台对话，切回活跃会话经 `session.resume` 无损恢复挂起审批/补丁卡且不重复落库；
  - 独立 Web 工作台左栏新增「活跃会话」管理区（`+ 并行` 按钮、8 态状态圆点、`WT` 隔离徽标、待审批/补丁数字徽标与悬停关闭），`Ctrl+K` 命令面板同步支持「新建并行会话」。
- **声明式工作区插件钩子与热重载闭环（Spec 008）**（`src/daemon/declarativeHooks.ts`、`src/daemon/serviceRegistry.ts`、`src/daemon/server.ts`）：
  - 支持 `<workspace>/.codehelm/hooks.json`（≤16 条，`beforeTool` / `afterTool` / `onSessionEnd` + `toolMatch` 通配 + `timeoutMs` 钳制），加载与执行前双重 fail-closed 拦截非安全命令，经沙箱执行并剥离凭据环境变量；
  - `ServiceRegistry` 新增 `replaceHooksByGroup` 按分组原子替换钩子，daemon 新增 `hooks.reload` RPC 并在 `addWorkspaceRoot` 切换工作区时自动重载目标目录钩子；Web 工作台「终端 & 服务」面板支持展示声明式钩子状态、告警与一键「重载钩子」。

## [1.3.0] - 2026-12-06

### 新增

- **多块原子补丁、命令流式输出、真实 Token 统计与 `/` 斜杠命令（Spec 003）**（`src/daemon/multiPatch.ts`、`src/daemon/tools.ts`、`src/daemon/model.ts`、`src/webview/slashCommands.js`）：
  - `apply_patch` 支持单文件 `edits: [{ search, replace, replaceAll? }]` 多块原子替换（兼容旧单块参数），自动保持 CRLF/LF，失配输出最接近行号与上下文片段，任一块失败整体不产补丁；
  - `bash_execute` 按 120ms 节流推送脱敏后的 `tool.output.delta` 实时流式输出（尾部保留 4000 字符），联动 `AbortSignal` 终止进程树；
  - 默认启用 OpenAI `stream_options.include_usage`（遇不兼容 400/422 端点自动降级重试）与 Anthropic 用量解析，精确统计真实 Token 与提示词缓存命中（`estimated: false` / `cached`）；
  - 新增 `/plan` `/dev` `/compact` `/clear` `/rollback` `/rules` `/export` 斜杠命令（支持 `/plan <任务>` / `/dev <任务>` 单轮覆盖）及历史会话实时搜索与 Markdown 导出。
- **独立三栏本地 Web Harness 工作台与配置闭环（Spec 004 / Spec 005）**（`src/webview/transport.js`、`src/daemon/webGateway.ts`、`src/daemon/webBridge.ts`、`src/daemon/userConfig.ts`、`out/web/`）：
  - 抽离统一 `PanelTransport` 适配层，一套前端同时运行于 VS Code `postMessage` 与浏览器同源 `WebSocket`；独立工作台产物分包至 `out/web/`（排除出 VSIX，插件体积零增长）；
  - 提供仅绑定 `127.0.0.1` 的本地安全网关（防 DNS Rebinding Host 校验、一次性 `ticket` 换 `HttpOnly; SameSite=Strict` Cookie、WS Host+Origin+Cookie 三重门禁、严格 CSP）及左（动态工作区切换与会话检索）/中（对话与输入）/右（懒加载文件树与预览、Git 内联 Diff、实时用量看板）三栏工程界面；
  - 模型与主题配置持久化至 `~/.codehelm/config.json`（POSIX `0600` / Windows DACL 加固），支持扩展版 `model.update` 免重启热切换。
- **Harness 工程运行时：任务清单、只读子代理与校验闭环（Spec 006）**（`src/daemon/todoState.ts`、`src/daemon/subagent.ts`、`src/daemon/harnessVerify.ts`、`src/daemon/harnessConfig.ts`）：
  - 新增 `todo_write` 与 `todo.updated` 事件维护四态任务清单（≤30 项、单条 ≤200 字符），上下文压缩后自动保留未完成项；
  - 新增 `spawn_subagent` 与 `subagent.started`/`subagent.ended` 事件，提供 depth=1 只读隔离调研子代理（硬限定 5 个只读工具，白名单外 fail-closed 拒绝）；
  - 新增 `verify_checks` 优先读 `.codehelm/harness.json` 配置、否则自动探测 `package.json`/`Cargo.toml`/`go.mod`/`pyproject.toml`，逐条经命令策略与审批门控执行并输出紧凑 PASS/FAIL 摘要（失败保留末尾 35 行）；
  - 支持 `.codehelm/harness.json` 配置 `verify`/`protectedPaths`/`contextFiles`/`maxToolRounds`/`maxSessionTokens`/`compactionMode`，损坏或越界安全降级并告警。
- **服务化扩展槽、命令面板、终端与服务面板及轨迹导出（Spec 007）**（`src/daemon/serviceRegistry.ts`、`src/webview/commandPalette.js`、`web/`）：
  - 新增 `ServiceRegistry` 运行时服务容器及 `ToolSlot` / `ContextSlot` / `LifecycleHookSlot` 三类异常隔离扩展槽；
  - 工作台新增 `Ctrl+K`/`Cmd+K` 全局命令面板与「终端 & 服务」面板，新增 `web.services.status` / `web.verify.run`（双重安全门控）/ `web.trace.export`（JSON/Markdown 轨迹导出）。
- **独立入口瘦身、`services.list` 实时闭环、双端对齐与 CI `smoke:web` 门禁**（`src/daemon/webMain.ts`、`shared/protocol.ts`、`scripts/smokeWeb.js`、`.github/workflows/ci.yml`）：
  - 剥离独立 Web 入口为 `node out/web/server.js`（`npm run web` / `web:open` 同步更新，旧 `--web` 参数提示迁移），显著收紧 daemon 打包体积；
  - 新增 `services.list` RPC 暴露实时 `ServiceRegistry` 快照，`web.services.status` 对接实时注册表并兼容外部 daemon 降级；
  - VS Code 侧边栏与 Web 工作台双端对齐 Commit Graph 迹线与 Todo/Subagent 展示；新增 `npm run smoke:web` 端到端冒烟并纳入 CI `test` 门禁。

### 安全

- **解释器/包装器免审批白名单降级为精确匹配**（`src/daemon/trust.ts`、`SECURITY.md`）：将 `sh`/`bash`/`zsh`/`cmd`/`powershell`/`pwsh`/`node`/`python`/`env`/`xargs`/`sudo` 等 34 个解释器与包装器纳入 `INTERPRETER_PROGRAMS`，命中后强制只生成整条 `exact` 规则，封堵内联代码免审批放大风险。

---

- v1.0.0 – v1.2.0 历史变更已归档至 [docs/changelog-1.0-1.2.md](docs/changelog-1.0-1.2.md)。
- v0.1.0 – v0.9.0（原 dsh 阶段）历史变更已归档至 [docs/changelog-pre-1.0.md](docs/changelog-pre-1.0.md)。

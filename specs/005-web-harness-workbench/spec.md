# Spec 005: Phase 1 — 独立 `out/web/` 分包 + 三栏 Harness 工作台 + `~/.codehelm/config.json` 独立模型配置闭环

- **分支**: `feat/v1.5-spec005-web-harness`
- **日期**: 2026-12-02
- **核心定位**: 对标 DeepSeek Harness（`dsh web` + `DSH-better-sidebar`），打造独立本地三栏 Agent 工作台，同时通过物理构建分包（`out/web/` 排除出 VSIX）确保 VS Code 插件包体零增长（`<= 320 KB`）。

## 核心交付

1. **用户级独立配置与凭据闭环（`src/daemon/userConfig.ts`）**
   - 配置落盘 `~/.codehelm/config.json`（POSIX `0600` / Windows DACL 收紧 + 原子写），记录最近工作区 `~/.codehelm/workspaces.json`。
   - Web 端保存模型配置后经 `model.update` 热切换至真实模型模式，免重启撤下「演示模式」横幅。
2. **独立 `out/web/` 三栏 Harness 工作台（`web/` + `src/webview/workbenchPanels.js`）**
   - **左栏（260px 可折叠）**：工作区标识、新建会话、常驻历史搜索与会话列表、设置/记忆/信任/深浅主题切换。
   - **中栏**：Web 专属欢迎页与快捷任务、Git 分支徽标、对话流与 Copilot 风格输入区。
   - **右栏（420px 可拖拽/收起）**：三 Tab 工程工作台——「文件」（懒加载目录树 + 只读预览 + 一键 `@` 引用）、「变更 & Diff」（Git 变更 + 待审补丁内联 Diff 审阅）、「迹线 & 成本」（Token / Cache Hit % 看板 + 执行迹线）。
3. **Web 桥接与网关升级（`src/daemon/webBridge.ts`、`src/daemon/webGateway.ts`、`src/daemon/index.ts`）**
   - 补齐 `settings.get/apply/probeModels`、`models.quickList`、`web.fs.list/read`、`web.git.status/diff`、`web.trajectory.summary`。
   - `webGateway.ts` 优先伺服 `out/web/`（兼容回落 `out/media/`）；`index.ts` 启动 `--web` 自动加载 `~/.codehelm/config.json` 并支持 `--open` 自动打开浏览器。

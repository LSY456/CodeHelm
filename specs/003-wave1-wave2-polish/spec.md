# Spec 003: 波次 1 + 波次 2 核心编码体验提质与安全纵深加固

- **分支**: `feat/v1.3-spec003`
- **日期**: 2026-12-01
- **硬性约束**: 零新增 runtime npm 依赖；VSIX 安装包体积 `<= 320 KB`（文件数 `<= 45`）；全量 `npm run check` 与 `smoke:protocol` 通过。

## 目标与功能范围

1. **解释器/包装器白名单安全加固（波次 2）**
   - `src/daemon/trust.ts` 收紧 `buildRuleForCommand`：凡经 `programOf` 规范化后命中高危命令或解释器/壳包装器（`sh`, `bash`, `zsh`, `cmd`, `powershell`, `pwsh`, `node`, `python`, `python3`, `env`, `xargs`, `sudo` 等），强制降级为 `exact` 整条信任规则，禁止生成 `prefix` 规则。
   - 更新 `SECURITY.md` 与 `trust.test.ts`。

2. **`apply_patch` 多块原子编辑与失配诊断（波次 1）**
   - 新增 `src/daemon/multiPatch.ts`：`normalizePatchEdits` 兼容旧 `{ search, replace, replaceAll? }` 与新 `{ edits: PatchEdit[] }`；`applyMultiPatch` 支持原子校验、原文件主换行符适配（CRLF/LF）、多命中歧义拒绝与失配最相近行号片段诊断（`<= 600` 字符）。
   - 在 `src/daemon/realAgent.ts` 接入 `apply_patch` 工具定义与执行路径。

3. **真实 Token 用量统计（波次 1）**
   - `OpenAICompatibleModel` 默认请求 `stream_options: { include_usage: true }`，遇到不兼容端点返回 400/422 且提及 `stream_options`/`include_usage`（且尚未产生增量）时自动降级关闭并重试一次；在 `parseSSE` 中提取 `usage` 及缓存命中 `cachedTokens`。
   - `AnthropicModel` 解析 `message_start` 与 `message_delta` 的真实 `usage`（含 cache read/creation）。
   - `shared/protocol.ts`、`realAgent.ts`、`src/usageSummary.ts`、`statusBar.js` 全链路透传精确用量（`estimated: false`）与缓存命中数，旧估算兜底保持兼容。

4. **`bash_execute` 实时流式输出（波次 1）**
   - `shared/protocol.ts` 新增 `tool.output.delta`（`EVENTS.ToolOutputDelta`）。
   - `src/daemon/tools.ts` 扩展 `executeCommand` / `CommandRunner` 支持 `onOutput` 与 `AbortSignal` 树终止。
   - `src/daemon/realAgent.ts` 以 120ms 节流合并 + 2048 字符切片 + `redactSecrets` 脱敏推送流式命令输出；Webview `messages.js` / `events.js` 实时展示限高可滚动输出框。

5. **输入框 `/` 斜杠命令与历史搜索/导出 Markdown（波次 1）**
   - 新增 `src/webview/slashCommands.js`，支持 `/plan`、`/dev`、`/compact`、`/clear`、`/rollback`、`/rules`、`/export` 补全菜单与发送拦截（含单轮临时 `/plan <prompt>` / `/dev <prompt>` 覆盖）。
   - 历史面板顶部增加 `#history-search` 实时关键词过滤，并在历史条目与对话区提供导出 Markdown 入口（`history.export`）；扩展宿主 `webviewPanel.ts` 承接 `slash.rules`、`slash.compact`、`history.export`。

# Spec 003 实施计划

1. **阶段 1（并行开发，零文件冲突）**：
   - `trust-guard`: 解释器白名单收敛（`src/daemon/trust.ts`, `src/daemon/trust.test.ts`, `SECURITY.md`）。
   - `patch-engine`: 多块原子编辑与失配诊断引擎（`src/daemon/multiPatch.ts`, `src/daemon/multiPatch.test.ts`）。
   - `model-usage`: OpenAI/Anthropic 真实 usage 解析与统计汇总（`src/daemon/model.ts`, `src/daemon/model.test.ts`, `src/usageSummary.ts`, `src/usageSummary.test.ts`）。
   - `webview-ux`: 斜杠命令、历史搜索/导出入口、流式命令输出渲染与缓存命中 tooltip（`src/webview/*`, `media/*`）。
2. **阶段 2（合流与协议/内核/宿主接线）**：
   - 合并 4 个 worker 分支。
   - 统一修改共享接口文件：`shared/protocol.ts`、`PROTOCOL.md`、`src/daemon/tools.ts`、`src/daemon/realAgent.ts`、`src/webviewPanel.ts`，补齐 `realAgent.test.ts` 与 `tools.test.ts` 集成测试。
3. **阶段 3（全量校验与本地提交）**：
   - `npm run format`、`npm run check`、`npm run smoke:protocol`、`npm run package` 验证 0 错误与 VSIX `<= 320 KB`。
   - 更新 `CHANGELOG.md` `[Unreleased]` 并本地提交。

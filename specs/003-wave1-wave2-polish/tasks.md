# Spec 003 任务清单

- [ ] `trust-guard`: 解释器/包装器强制限用 `exact` 规则并更新 `SECURITY.md` 与单测
- [ ] `patch-engine`: 实现 `multiPatch.ts` 原子多块替换、换行兼容与最接近行号诊断并单测
- [ ] `model-usage`: 解析 OpenAI/Anthropic 真实 `usage` 与缓存命中、`stream_options` 400/422 自动降级并更新 `usageSummary`
- [ ] `webview-ux`: 实现 `/` 斜杠命令补全与拦截、历史搜索框与导出按钮、`tool.output.delta` 实时预览与单测
- [ ] Coordinator: 合并 worker 分支并接线 `shared/protocol.ts`、`PROTOCOL.md`、`tools.ts`、`realAgent.ts`、`webviewPanel.ts`
- [ ] Coordinator: 补齐 `realAgent.test.ts` / `tools.test.ts`，跑通全量 `npm run check` 与打包守卫，提交 `feat/v1.3-spec003`

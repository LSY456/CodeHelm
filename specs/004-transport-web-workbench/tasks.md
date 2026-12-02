# Spec 004 任务清单

- [ ] `transport-core`: 实现 `transport.js` 并改造 `panelCore.js` / `events.js` + 单测
- [ ] `web-diff-ui`: 实现 `webDiff.js` 轻量行级 Diff 审阅、Blob 导出、宽屏与独立浏览器主题 CSS + 单测
- [ ] `web-gateway`: 实现 `webGateway.ts` 独立安全网关（Host/Origin/Cookie/ticket/CSP）+ 单测
- [ ] `web-bridge`: 实现 `webBridge.ts` 浏览器 ↔ Daemon 桥接层 + 端到端单测
- [ ] Coordinator: 接线 `src/daemon/index.ts`、`package.json`、`CHANGELOG.md`、`README.md`
- [ ] Coordinator: 跑通全量 `npm run check`、`smoke:protocol`、`package`（VSIX <= 320 KB）并本地提交

# Spec 005 任务清单

- [ ] `user-config`: 实现 `~/.codehelm/config.json` 与最近工作区持久化 + 单测
- [ ] `web-bridge-v2`: 补齐 `webBridge.ts` 设置/模型探测/文件树/Git Diff/成本汇总 + 单测
- [ ] `web-workbench-ui`: 实现 `web/index.html` 三栏骨架与 `web/workbench.css` 深浅工程主题
- [ ] `web-workbench-app`: 实现 `web/workbench.js` 与 `src/webview/workbenchPanels.js` + 单测
- [ ] Coordinator: 接线 `esbuild.js`、`out/web/` 分包排除、`server.ts` `model.update` 热配置、`webGateway.ts`、`index.ts`
- [ ] Coordinator: 全量 `npm run check`、`smoke:protocol`、`package`（VSIX 零膨胀）并本地提交

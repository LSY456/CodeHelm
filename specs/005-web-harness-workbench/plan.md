# Spec 005 实施计划

1. **阶段 1（4 路并行零冲突开发）**：
   - `user-config`: `src/daemon/userConfig.ts` + `userConfig.test.ts`
   - `web-bridge-v2`: `src/daemon/webBridge.ts` + `webBridge.test.ts`
   - `web-workbench-ui`: `web/index.html` + `web/workbench.css`
   - `web-workbench-app`: `web/workbench.js` + `src/webview/workbenchPanels.js` + `workbenchPanels.test.js`
2. **阶段 2（Coordinator 集中收口与分包接线）**：
   - `esbuild.js`、`.vscodeignore`、`scripts/checkPackage.js`、`tsconfig.web.json`、`shared/protocol.ts`、`src/daemon/server.ts`、`src/daemon/webGateway.ts`、`src/daemon/index.ts`、`package.json`、`CHANGELOG.md`、`README.md`。
3. **阶段 3（全量验证与本地提交）**：
   - `npm run format`、`npm run check`、`npm run smoke:protocol`、`npm run package`，确保 VSIX `<= 320 KB`（且不含 `out/web/`），本地提交。

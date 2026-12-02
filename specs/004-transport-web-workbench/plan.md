# Spec 004 实施计划

1. **阶段 1（4 路并行开发，零文件冲突）**：
   - `transport-core`: `src/webview/transport.js`、`transport.test.js`、`panelCore.js`、`events.js`。
   - `web-diff-ui`: `src/webview/webDiff.js`、`webDiff.test.js`、`media/webview.{html,css,js}`、`src/webview/panel.test.js`。
   - `web-gateway`: `src/daemon/webGateway.ts`、`webGateway.test.ts`。
   - `web-bridge`: `src/daemon/webBridge.ts`、`webBridge.test.ts`。
2. **阶段 2（CLI 接线与文档）**：
   - Coordinator 接线 `src/daemon/index.ts`（`--web` / `--web-port`）与 `package.json`（`npm run web`），同步更新 `CHANGELOG.md` 与 `README.md`。
3. **阶段 3（全量校验与本地提交）**：
   - 运行 `npm run format`、`npm run check`、`npm run smoke:protocol`、`npm run package`，确认全绿与 VSIX `<= 320 KB`，本地提交到 `feat/v1.4-spec004`。

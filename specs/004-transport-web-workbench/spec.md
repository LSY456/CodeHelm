# Spec 004: 波次 3 — 前端 Transport 抽象与独立本地 Web 工作台原型

- **分支**: `feat/v1.4-spec004`
- **日期**: 2026-12-02
- **硬性约束**: 零新增 runtime npm 依赖；VSIX 体积保持 `<= 320 KB`（文件数 `<= 45`）；VS Code 侧边栏既有功能与 1156+ 单测零回归；本地 Web 网关默认关闭，仅通过 `--web` 显式启用。

## 目标与功能范围

1. **前端 `Transport` 通信抽象（`src/webview/transport.js`）**
   - 统一 `PanelTransport` 接口（`kind`、`postMessage`、`subscribe`、`dispose?`）。
   - 提供 `createVsCodeTransport()`、`createWebSocketTransport()`（同源 `/ws` + 断线指数退避重连 + 建连自动发 `ready`）与 `createDefaultTransport()` 自动探测。
   - `panelCore.js` 与 `events.js` 切换至 `transport`，同时保留 `ctx.vscode` 兼容别名。

2. **本地 Web 安全网关（`src/daemon/webGateway.ts`）**
   - 仅绑定 `127.0.0.1` 独立端口，不改动 Daemon 原有 WS 端口的 `404 + 拒 Origin` 铁律。
   - 四道安全门禁：Host 白名单（防 DNS Rebinding）、一次性 `ticket` 换 `HttpOnly; SameSite=Strict` 会话 Cookie 并 `302` 抹除 URL 票据、WS 升级三重校验（Host + Origin + Cookie）、严格 CSP + 随机 `nonce` 复用 `out/media/webview.{html,css,js}`。

3. **本地 Web ↔ Daemon 桥接层（`src/daemon/webBridge.ts`）**
   - 纯 Node 零 `vscode` 依赖，代表浏览器直连同机 Daemon JSON-RPC WS，完成握手、会话管理、`.codehelm/history.json` 持久化、`@` 文件引用、图片校验、`/rules`、`/compact`、导出 Markdown、审批/计划/补丁/Worktree 全闭环。

4. **宽屏工作台自适应与轻量内联 Diff 审阅（`src/webview/webDiff.js`、`media/webview.css`）**
   - 零外部依赖行级 LCS Diff 算法 + 轻量审阅浮层（支持应用/拒绝/关闭），浏览器环境支持 `.md` Blob 下载。
   - `body.codehelm-web` 独立深浅色主题变量兜底与 `@media (min-width: 960px)` 宽屏自适应布局。

5. **独立 CLI 启动入口（`src/daemon/index.ts`、`package.json`）**
   - 新增 `--web` 与 `--web-port <n>` 参数及 `npm run web` 快捷脚本，打印 `CODEHELM_WEB_URL=http://127.0.0.1:<port>/?ticket=<bootstrapToken>`。

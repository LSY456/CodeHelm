/**
 * CodeHelm 独立本地 Web 工作台入口（不打入 VS Code VSIX）。
 *
 * 参数解析与服务编排位于 `./webRunner`（纯模块、无顶层自启副作用），
 * 供 `node out/web/server.js` 与 `codehelm web` 共享同源实现。
 */
import { startWebWorkbenchCli } from './webRunner';

startWebWorkbenchCli(process.argv.slice(2)).catch((err) => {
  console.error('[codehelm-web] fatal:', err);
  process.exit(1);
});

/**
 * dsh 参考 daemon 入口。
 *
 * 用法：
 *   node out/daemon/index.js \
 *     [--port <n>] [--port-file <path>] [--workspace <path>]... \
 *     [--preset <name>] [--api-key <key>] \
 *     [--agent mock|real|auto] [--fake-model]
 *
 * `--workspace` 可重复：第一个是主根（`.codehelm/`、日志、端口文件、命令初始 cwd 都在它下面），
 * 其余只放宽读写可达范围。不传则退回进程 cwd。
 *
 * Token 优先取环境变量 CODEHELM_DAEMON_TOKEN，其次 --token 参数。
 * 端口就绪后向 stdout 输出一行 `CODEHELM_DAEMON_PORT=<port>`，便于父进程捕获。
 */
import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { startDaemonServer } from './server';
import { attachStreamLog } from './logFile';
import { codehelmDirPath, ensureCodeHelmDir } from '../../shared/codehelmDir';
import { startWebGateway, WebGatewayHandle } from './webGateway';
import { attachWebBridge } from './webBridge';
import {
  loadRecentWorkspaces,
  loadUserConfig,
  recordRecentWorkspace,
  saveUserConfig,
} from './userConfig';

interface CliArgs {
  port: number;
  portFile?: string;
  /**
   * 全部 `--workspace`（可重复出现），`[0]` 为主根。
   *
   * 主根决定 `.codehelm/`、日志、端口文件、命令初始 cwd 的落点；其余根只放宽读写可达范围。
   * 一个进程对应一个窗口，所以根列表在启动时定下来，运行中不再变。
   */
  workspaces: string[];
  preset: string;
  apiKey?: string;
  token: string;
  agent: 'mock' | 'real' | 'auto';
  provider: 'openai' | 'anthropic' | 'auto';
  fakeModel: boolean;
  /** C2：日志落盘路径（缺省 <workspace>/.codehelm/logs/daemon.log） */
  logFile: string;
  /** Spec 004：启用独立本地 Web 工作台网关（默认关闭） */
  web: boolean;
  /** Spec 004：本地 Web 工作台端口（默认 0 随机） */
  webPort: number;
  /** Spec 004：自定义静态资源目录（默认优先 ../web，回落 ../media） */
  webMediaDir?: string;
  /** Spec 005：启动本地 Web 工作台后自动打开系统默认浏览器 */
  openBrowser: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    port: 0,
    workspaces: [],
    preset: 'default',
    token: process.env.CODEHELM_DAEMON_TOKEN ?? '',
    agent: 'auto',
    provider: 'auto',
    fakeModel: false,
    logFile: '',
    web: false,
    webPort: 0,
    openBrowser: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case '--port':
        args.port = Number(next());
        break;
      case '--port-file':
        args.portFile = next();
        break;
      case '--workspace':
        // 可重复出现：第一个是主根，其余只放宽读写范围
        args.workspaces.push(next());
        break;
      case '--preset':
        args.preset = next();
        break;
      case '--api-key':
        args.apiKey = next();
        break;
      case '--token':
        args.token = next();
        break;
      case '--agent':
        args.agent = next() as CliArgs['agent'];
        break;
      case '--provider':
        args.provider = next() as CliArgs['provider'];
        break;
      case '--fake-model':
        args.fakeModel = true;
        break;
      case '--log-file':
        args.logFile = next();
        break;
      case '--web':
        args.web = true;
        break;
      case '--web-port':
        args.webPort = Number(next());
        break;
      case '--web-media-dir':
        args.webMediaDir = next();
        break;
      case '--open':
        args.openBrowser = true;
        break;
    }
  }
  return args;
}

function openExternalUrl(url: string): void {
  try {
    if (process.platform === 'win32') {
      const child = cp.spawn('cmd', ['/c', 'start', '', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
    } else if (process.platform === 'darwin') {
      const child = cp.spawn('open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
    } else {
      const child = cp.spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
    }
  } catch (err) {
    console.warn(
      `[codehelm-web] 自动打开浏览器失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  // 没给 --workspace 时退回进程 cwd（与改动前一致，单独跑 daemon 调试时用得上）
  if (args.workspaces.length === 0) args.workspaces.push(process.cwd());
  const primary = args.workspaces[0];

  // P0-3：`.codehelm/` 单点创建 —— 先建目录并写下自守的 .gitignore，之后 logFile / trajectory /
  // trustStore 才往里写，不会留下"目录已存在但没有忽略规则"的窗口。
  // 多根时只建主根这一份：会话记录、信任、记忆、快照都只有一个来源。
  ensureCodeHelmDir(codehelmDirPath(primary));

  // C2 日志落盘：tee stdout/stderr 到日志文件（缺省 <workspace>/.codehelm/logs/daemon.log），
  // 覆盖 daemon 全生命周期输出（启动、握手、异常、信任规则等），进程退出后仍可排查。
  const logFile = args.logFile || path.join(primary, '.codehelm', 'logs', 'daemon.log');
  const restoreLog = attachStreamLog(logFile);

  if (!args.token) {
    if (args.web) {
      // 独立本地 Web 模式下未传外部 token 时，自动生成仅进程内使用的随机 24 字节凭证
      args.token = crypto.randomBytes(24).toString('hex');
    } else {
      console.error(
        '[codehelm-daemon] 缺少 token：请通过环境变量 CODEHELM_DAEMON_TOKEN 或 --token 提供。',
      );
      restoreLog();
      process.exit(1);
    }
  }

  const handle = await startDaemonServer({
    token: args.token,
    workspaceRoot: primary,
    // 多根：全部文件夹都可读写；主根仍是 `.codehelm/` 与相对路径的锚点
    workspaceRoots: args.workspaces,
    preset: args.preset,
    apiKey: args.apiKey,
    agent: args.agent,
    provider: args.provider,
    fakeModel: args.fakeModel,
    port: args.port,
    onPort: (port) => {
      console.log(`CODEHELM_DAEMON_PORT=${port}`);
      const extra = args.workspaces.length > 1 ? `, +${args.workspaces.length - 1} more` : '';
      console.log(
        `[codehelm-daemon] listening on ws://127.0.0.1:${port} (workspace: ${primary}${extra}, preset: ${args.preset})`,
      );
      if (args.portFile) {
        fs.mkdirSync(path.dirname(args.portFile), { recursive: true });
        // `workspace` 保留为主根：旧读者只认这个字段，删掉就是破坏性变更。
        // `workspaces` 是新增的全量列表，旧读者会忽略未知字段。
        fs.writeFileSync(
          args.portFile,
          JSON.stringify(
            { port, pid: process.pid, workspace: primary, workspaces: args.workspaces },
            null,
            2,
          ),
        );
      }
    },
  });

  let webHandle: WebGatewayHandle | undefined;
  if (args.web) {
    const webOutDir = path.resolve(__dirname, '../web');
    const mediaOutDir = path.resolve(__dirname, '../media');
    const mediaDir =
      args.webMediaDir ||
      (fs.existsSync(path.join(webOutDir, 'index.html')) ? webOutDir : mediaOutDir);
    let activeWorkspace = primary;
    const activeWorkspaces = [...args.workspaces];
    let recentWorkspaces = recordRecentWorkspace(primary);
    const configStore = {
      load: () => loadUserConfig(),
      save: (patch: Parameters<typeof saveUserConfig>[0]) => saveUserConfig(patch),
    };
    webHandle = await startWebGateway({
      port: args.webPort,
      mediaDir,
      onClient: (ws) => {
        attachWebBridge(ws, {
          daemonPort: handle.port,
          daemonToken: args.token,
          workspaceRoot: activeWorkspace,
          workspaceRoots: activeWorkspaces,
          configStore,
          recentWorkspaces: recentWorkspaces.length ? recentWorkspaces : loadRecentWorkspaces(),
          onWorkspaceSelect: (dir) => {
            const resolved = handle.addWorkspaceRoot
              ? handle.addWorkspaceRoot(dir)
              : path.resolve(dir);
            activeWorkspace = resolved;
            if (!activeWorkspaces.includes(resolved)) {
              activeWorkspaces.push(resolved);
            }
            recentWorkspaces = recordRecentWorkspace(resolved);
            return {
              workspaceRoot: resolved,
              workspaceRoots: [...activeWorkspaces],
              recentWorkspaces,
            };
          },
        });
      },
    });
    console.log(`CODEHELM_WEB_URL=${webHandle.bootstrapUrl}`);
    console.log(
      `[codehelm-web] 本地 Web 工作台已就绪（一次性登录链接）：${webHandle.bootstrapUrl}`,
    );
    if (args.openBrowser) {
      openExternalUrl(webHandle.bootstrapUrl);
    }
  }

  const shutdown = async (signal: string) => {
    console.log(`[codehelm-daemon] received ${signal}, shutting down`);
    if (args.portFile) {
      try {
        fs.unlinkSync(args.portFile);
      } catch {
        /* ignore */
      }
    }
    if (webHandle) await webHandle.close();
    await handle.close();
    restoreLog();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  // 保持进程存活
  setInterval(() => {}, 1 << 30);
}

main().catch((err) => {
  console.error('[codehelm-daemon] fatal:', err);
  process.exit(1);
});

/**
 * CodeHelm 独立本地 Web 工作台入口（不打入 VS Code VSIX）。
 *
 * 用法：
 *   node out/web/server.js \
 *     [--workspace <path>]... [--port <n>] [--web-port <n>] \
 *     [--web-media-dir <path>] [--open] \
 *     [--preset <name>] [--api-key <key>] [--token <token>] \
 *     [--agent mock|real|auto] [--provider openai|anthropic|auto] \
 *     [--fake-model] [--log-file <path>] [--port-file <path>]
 *
 * 未传 `--token` 且环境变量 `CODEHELM_DAEMON_TOKEN` 为空时，自动生成仅进程内使用的随机 24 字节 hex token。
 * 启动就绪后向 stdout 输出 `CODEHELM_DAEMON_PORT=<port>` 与 `CODEHELM_WEB_URL=<url>`。
 */
import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { startDaemonServer } from './server';
import { attachStreamLog } from './logFile';
import { codehelmDirPath, ensureCodeHelmDir } from '../../shared/codehelmDir';
import { startWebGateway } from './webGateway';
import { attachWebBridge } from './webBridge';
import {
  loadRecentWorkspaces,
  loadUserConfig,
  recordRecentWorkspace,
  saveUserConfig,
} from './userConfig';

interface WebCliArgs {
  port: number;
  portFile?: string;
  workspaces: string[];
  preset: string;
  apiKey?: string;
  token: string;
  agent: 'mock' | 'real' | 'auto';
  provider: 'openai' | 'anthropic' | 'auto';
  fakeModel: boolean;
  logFile: string;
  webPort: number;
  webMediaDir?: string;
  openBrowser: boolean;
}

function parseArgs(argv: string[]): WebCliArgs {
  const args: WebCliArgs = {
    port: 0,
    workspaces: [],
    preset: 'default',
    token: process.env.CODEHELM_DAEMON_TOKEN ?? '',
    agent: 'auto',
    provider: 'auto',
    fakeModel: false,
    logFile: '',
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
        args.agent = next() as WebCliArgs['agent'];
        break;
      case '--provider':
        args.provider = next() as WebCliArgs['provider'];
        break;
      case '--fake-model':
        args.fakeModel = true;
        break;
      case '--log-file':
        args.logFile = next();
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

function resolveDefaultMediaDir(): string {
  // 构建产物位于 out/web/server.js，__dirname 本身就是 out/web/
  if (fs.existsSync(path.join(__dirname, 'index.html'))) {
    return __dirname;
  }
  const siblingWebDir = path.resolve(__dirname, '../web');
  if (fs.existsSync(path.join(siblingWebDir, 'index.html'))) {
    return siblingWebDir;
  }
  return path.resolve(__dirname, '../media');
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.workspaces.length === 0) args.workspaces.push(process.cwd());
  const primary = args.workspaces[0];

  ensureCodeHelmDir(codehelmDirPath(primary));

  const logFile = args.logFile || path.join(primary, '.codehelm', 'logs', 'daemon.log');
  const restoreLog = attachStreamLog(logFile);

  if (!args.token) {
    // 独立本地 Web 模式下未传外部 token 时，自动生成仅进程内使用的随机 24 字节凭证
    args.token = crypto.randomBytes(24).toString('hex');
  }

  const handle = await startDaemonServer({
    token: args.token,
    workspaceRoot: primary,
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

  const mediaDir = args.webMediaDir || resolveDefaultMediaDir();
  let activeWorkspace = primary;
  const activeWorkspaces = [...args.workspaces];
  let recentWorkspaces = recordRecentWorkspace(primary);
  const configStore = {
    load: () => loadUserConfig(),
    save: (patch: Parameters<typeof saveUserConfig>[0]) => saveUserConfig(patch),
  };

  const webHandle = await startWebGateway({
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
  console.log(`[codehelm-web] 本地 Web 工作台已就绪（一次性登录链接）：${webHandle.bootstrapUrl}`);
  if (args.openBrowser) {
    openExternalUrl(webHandle.bootstrapUrl);
  }

  const shutdown = async (signal: string) => {
    console.log(`[codehelm-web] received ${signal}, shutting down`);
    if (args.portFile) {
      try {
        fs.unlinkSync(args.portFile);
      } catch {
        /* ignore */
      }
    }
    await webHandle.close();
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
  console.error('[codehelm-web] fatal:', err);
  process.exit(1);
});

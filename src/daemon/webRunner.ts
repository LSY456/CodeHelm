/**
 * CodeHelm 独立本地 Web 工作台启动器（纯模块，零顶层自执行副作用）。
 *
 * 同时供以下两处复用：
 *  1. `src/daemon/webMain.ts` -> `out/web/server.js`
 *  2. `src/cli/webCommand.ts` -> `out/cli/codehelm.js` (`codehelm web`)
 *
 * 启动就绪后向 stdout 输出 `CODEHELM_DAEMON_PORT=<port>` 与 `CODEHELM_WEB_URL=<url>`。
 */
import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { codehelmDirPath, ensureCodeHelmDir } from '../../shared/codehelmDir';
import { resolveCliModelConfig } from '../cli/runtimeConfig';
import { attachStreamLog } from './logFile';
import { startDaemonServer } from './server';
import {
  loadRecentWorkspaces,
  loadUserConfig,
  recordRecentWorkspace,
  saveUserConfig,
} from './userConfig';
import { attachWebBridge } from './webBridge';
import { startWebGateway } from './webGateway';

export interface WebCliArgs {
  help: boolean;
  port: number;
  portFile?: string;
  workspaces: string[];
  preset: string;
  presetExplicit: boolean;
  apiKey?: string;
  token: string;
  agent: 'mock' | 'real' | 'auto';
  provider: 'openai' | 'anthropic' | 'auto';
  providerExplicit: boolean;
  fakeModel: boolean;
  logFile: string;
  webPort: number;
  webMediaDir?: string;
  openBrowser: boolean;
}

export interface StartWebWorkbenchOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

const BOOLEAN_FLAGS: ReadonlySet<string> = new Set(['--fake-model', '--open', '--help', '-h']);

const VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--port',
  '--port-file',
  '--workspace',
  '-w',
  '--preset',
  '--api-key',
  '--token',
  '--agent',
  '--provider',
  '--log-file',
  '--web-port',
  '--web-media-dir',
]);

const VALID_AGENTS: ReadonlySet<string> = new Set(['mock', 'real', 'auto']);
const VALID_PROVIDERS: ReadonlySet<string> = new Set(['openai', 'anthropic', 'auto']);

export const WEB_RUNNER_USAGE = [
  '用法：codehelm web [选项]',
  '',
  '启动 CodeHelm 本地三栏 Web 工作台（仅绑定 127.0.0.1，一次性票据鉴权）。',
  '',
  '选项：',
  '  -w, --workspace <dir>       指定工作区目录（可重复传入多根，默认当前目录）',
  '  --open                      就绪后自动在系统默认浏览器打开工作台',
  '  --web-port <port>           指定 Web 网关监听端口（默认 0 随机空闲端口）',
  '  --port <port>               指定内部 Daemon WebSocket 端口（默认 0 随机空闲端口）',
  '  --preset <id>               指定模型服务商预设（如 deepseek / anthropic / ollama / openai）',
  '  --provider <type>           指定协议类型：openai | anthropic | auto',
  '  --api-key <key>             覆盖本次运行的模型 API Key',
  '  --agent <mode>              Agent 模式：auto | real | mock（默认 auto）',
  '  --token <token>             指定内部 Daemon 握手凭证（默认自动生成随机凭证）',
  '  --web-media-dir <dir>       自定义前端静态资源目录',
  '  --log-file <path>           自定义 Daemon 日志输出路径',
  '  --port-file <path>          将 Daemon 端口信息写入指定 JSON 文件',
  '  --fake-model                使用内置关键字假模型（仅供本地离线冒烟测试）',
  '  -h, --help                  显示帮助信息并退出',
].join('\n');

function isKnownFlagToken(token: string): boolean {
  if (BOOLEAN_FLAGS.has(token) || VALUE_FLAGS.has(token)) return true;
  if (token.startsWith('--')) {
    const eq = token.indexOf('=');
    if (eq > 2) {
      const head = token.slice(0, eq);
      return BOOLEAN_FLAGS.has(head) || VALUE_FLAGS.has(head);
    }
  }
  return false;
}

function parsePortNumber(flag: string, raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new Error(`参数 ${flag} 需为 0-65535 的整数（当前：${raw}）`);
  }
  return n;
}

/**
 * 解析并严格校验 Web 工作台 CLI 参数。
 * 遇到未知参数、缺失参数值或非法枚举/端口号时抛出中文 Error。
 */
export function parseWebCliArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): WebCliArgs {
  const args: WebCliArgs = {
    help: false,
    port: 0,
    workspaces: [],
    preset: 'default',
    presetExplicit: false,
    token: env.CODEHELM_DAEMON_TOKEN ?? '',
    agent: 'auto',
    provider: 'auto',
    providerExplicit: false,
    fakeModel: false,
    logFile: '',
    webPort: 0,
    openBrowser: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    let flag = raw;
    let inlineVal: string | undefined;
    if (raw.startsWith('--')) {
      const eqIdx = raw.indexOf('=');
      if (eqIdx > 2) {
        flag = raw.slice(0, eqIdx);
        inlineVal = raw.slice(eqIdx + 1);
      }
    }

    if (BOOLEAN_FLAGS.has(flag)) {
      if (inlineVal !== undefined) {
        throw new Error(`布尔参数 ${flag} 不接受取值`);
      }
      switch (flag) {
        case '--fake-model':
          args.fakeModel = true;
          break;
        case '--open':
          args.openBrowser = true;
          break;
        case '--help':
        case '-h':
          args.help = true;
          break;
      }
      continue;
    }

    if (VALUE_FLAGS.has(flag)) {
      let val: string | undefined;
      if (inlineVal !== undefined) {
        val = inlineVal;
      } else {
        const candidate = argv[i + 1];
        if (candidate === undefined || isKnownFlagToken(candidate)) {
          throw new Error(`参数 ${flag} 缺少取值`);
        }
        i += 1;
        val = candidate;
      }
      if (!val || val.trim().length === 0) {
        throw new Error(`参数 ${flag} 缺少取值`);
      }

      switch (flag) {
        case '--port':
          args.port = parsePortNumber(flag, val);
          break;
        case '--port-file':
          args.portFile = val;
          break;
        case '--workspace':
        case '-w':
          args.workspaces.push(val);
          break;
        case '--preset':
          args.preset = val;
          args.presetExplicit = true;
          break;
        case '--api-key':
          args.apiKey = val;
          break;
        case '--token':
          args.token = val;
          break;
        case '--agent':
          if (!VALID_AGENTS.has(val)) {
            throw new Error(`参数 --agent 仅支持 mock | real | auto（当前：${val}）`);
          }
          args.agent = val as WebCliArgs['agent'];
          break;
        case '--provider':
          if (!VALID_PROVIDERS.has(val)) {
            throw new Error(`参数 --provider 仅支持 openai | anthropic | auto（当前：${val}）`);
          }
          args.provider = val as WebCliArgs['provider'];
          args.providerExplicit = true;
          break;
        case '--log-file':
          args.logFile = val;
          break;
        case '--web-port':
          args.webPort = parsePortNumber(flag, val);
          break;
        case '--web-media-dir':
          args.webMediaDir = val;
          break;
      }
      continue;
    }

    throw new Error(`未知参数：${raw}`);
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

export function resolveDefaultMediaDir(baseDir: string = __dirname): string {
  // 构建产物位于 out/web/server.js 时，__dirname 本身就是 out/web/
  if (fs.existsSync(path.join(baseDir, 'index.html'))) {
    return baseDir;
  }
  // 构建产物位于 out/cli/codehelm.js 时，../web 指向 out/web/
  const siblingWebDir = path.resolve(baseDir, '../web');
  if (fs.existsSync(path.join(siblingWebDir, 'index.html'))) {
    return siblingWebDir;
  }
  return path.resolve(baseDir, '../media');
}

export async function startWebWorkbenchCli(
  argv: string[],
  opts?: StartWebWorkbenchOptions,
): Promise<void> {
  const env = opts?.env ?? process.env;
  const baseCwd = opts?.cwd ?? process.cwd();
  const args = parseWebCliArgs(argv, env);

  if (args.help) {
    console.log(WEB_RUNNER_USAGE);
    return;
  }

  const rawWorkspaces = args.workspaces.length > 0 ? args.workspaces : [baseCwd];
  const workspaces = rawWorkspaces.map((w) => path.resolve(baseCwd, w));
  const primary = workspaces[0];

  // 未显式传 --api-key 时，自动从环境变量 / ~/.codehelm/config.json 回退补齐初始模型配置，
  // 保持 `node out/web/server.js` 与 `codehelm web` 体验完全一致。
  const resolvedCfg = resolveCliModelConfig(
    {
      apiKey: args.apiKey,
      preset: args.presetExplicit ? args.preset : undefined,
      provider: args.providerExplicit ? args.provider : undefined,
      fakeModel: args.fakeModel,
    },
    { env },
  );
  const effectiveApiKey = args.apiKey ?? (resolvedCfg.apiKey || undefined);
  const effectivePreset = args.presetExplicit ? args.preset : resolvedCfg.preset;
  const effectiveProvider = args.providerExplicit ? args.provider : resolvedCfg.provider;

  ensureCodeHelmDir(codehelmDirPath(primary));

  const logFile = args.logFile
    ? path.resolve(baseCwd, args.logFile)
    : path.join(primary, '.codehelm', 'logs', 'daemon.log');
  const restoreLog = attachStreamLog(logFile);

  if (!args.token) {
    // 独立本地 Web 模式下未传外部 token 时，自动生成仅进程内使用的随机 24 字节凭证
    args.token = crypto.randomBytes(24).toString('hex');
  }

  const portFilePath = args.portFile ? path.resolve(baseCwd, args.portFile) : undefined;

  const handle = await startDaemonServer({
    token: args.token,
    workspaceRoot: primary,
    workspaceRoots: workspaces,
    preset: effectivePreset,
    apiKey: effectiveApiKey,
    agent: args.agent,
    provider: effectiveProvider,
    fakeModel: args.fakeModel,
    port: args.port,
    onPort: (port) => {
      console.log(`CODEHELM_DAEMON_PORT=${port}`);
      const extra = workspaces.length > 1 ? `, +${workspaces.length - 1} more` : '';
      console.log(
        `[codehelm-daemon] listening on ws://127.0.0.1:${port} (workspace: ${primary}${extra}, preset: ${effectivePreset})`,
      );
      if (portFilePath) {
        fs.mkdirSync(path.dirname(portFilePath), { recursive: true });
        fs.writeFileSync(
          portFilePath,
          JSON.stringify({ port, pid: process.pid, workspace: primary, workspaces }, null, 2),
        );
      }
    },
  });

  const mediaDir = args.webMediaDir
    ? path.resolve(baseCwd, args.webMediaDir)
    : resolveDefaultMediaDir();
  let activeWorkspace = primary;
  const activeWorkspaces = [...workspaces];
  let recentWorkspaces = recordRecentWorkspace(primary);
  let userUpdatedApiKey = false;
  const configStore = {
    load: () => {
      const persisted = loadUserConfig();
      const mergedApiKey = userUpdatedApiKey
        ? (persisted.apiKey ?? effectiveApiKey)
        : (args.apiKey ?? persisted.apiKey ?? effectiveApiKey);
      return mergedApiKey ? { ...persisted, apiKey: mergedApiKey } : persisted;
    },
    save: (patch: Parameters<typeof saveUserConfig>[0]) => {
      if (patch.apiKey !== undefined) {
        userUpdatedApiKey = true;
      }
      return saveUserConfig(patch);
    },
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

  await new Promise<void>((resolve) => {
    let shuttingDown = false;
    const keepAlive = setInterval(() => {}, 1 << 30);

    const shutdown = async (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      clearInterval(keepAlive);
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
      console.log(`[codehelm-web] received ${signal}, shutting down`);
      if (portFilePath) {
        try {
          fs.unlinkSync(portFilePath);
        } catch {
          /* ignore */
        }
      }
      await webHandle.close();
      await handle.close();
      restoreLog();
      resolve();
      process.exit(0);
    };

    const onSigint = () => void shutdown('SIGINT');
    const onSigterm = () => void shutdown('SIGTERM');
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
  });
}

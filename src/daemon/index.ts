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
import * as fs from 'fs';
import * as path from 'path';
import { startDaemonServer } from './server';
import { attachStreamLog } from './logFile';
import { codehelmDirPath, ensureCodeHelmDir } from '../../shared/codehelmDir';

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
  /** 仅用于识别旧的 `--web` 参数并引导用户改用独立入口 out/web/server.js */
  web: boolean;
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
    }
  }
  return args;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.web) {
    console.error(
      '[codehelm-daemon] 独立本地 Web 工作台已剥离至专用入口，' +
        '请改用 `node out/web/server.js` 或 `npm run web`（自动打开浏览器请用 `npm run web:open`）。',
    );
    process.exit(1);
  }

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
    console.error(
      '[codehelm-daemon] 缺少 token：请通过环境变量 CODEHELM_DAEMON_TOKEN 或 --token 提供。',
    );
    restoreLog();
    process.exit(1);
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

  const shutdown = async (signal: string) => {
    console.log(`[codehelm-daemon] received ${signal}, shutting down`);
    if (args.portFile) {
      try {
        fs.unlinkSync(args.portFile);
      } catch {
        /* ignore */
      }
    }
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

/**
 * `codehelm web` 子命令模块（Spec 009）。
 *
 * 复用 `../daemon/webRunner` 的同源参数校验与本地 Web 工作台启动编排，
 * 默认将当前终端目录（`io.cwd`）作为主工作区根注入。
 */
import {
  WEB_RUNNER_USAGE,
  parseWebCliArgs,
  startWebWorkbenchCli,
  type StartWebWorkbenchOptions,
} from '../daemon/webRunner';
import { createDefaultCliIO, type CliIO } from './runtimeConfig';

export const WEB_HELP_TEXT = `${WEB_RUNNER_USAGE}\n\n示例：\n  codehelm web\n  codehelm web --open\n  codehelm web -w ./packages/api --web-port 3210 --open\n`;

export interface WebCommandDeps {
  startWeb?: (argv: string[], opts?: StartWebWorkbenchOptions) => Promise<void>;
}

export async function executeWebCommand(
  argv: string[],
  io: CliIO = createDefaultCliIO(),
  deps?: WebCommandDeps,
): Promise<number> {
  let parsed;
  try {
    parsed = parseWebCliArgs(argv, io.env);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.stderr.write(`参数错误：${msg}\n使用 "codehelm web --help" 查看可用选项。\n`);
    return 2;
  }

  if (parsed.help) {
    io.stdout.write(WEB_HELP_TEXT);
    return 0;
  }

  const forwardedArgv =
    parsed.workspaces.length === 0 ? ['--workspace', io.cwd, ...argv] : [...argv];
  const startWeb = deps?.startWeb ?? startWebWorkbenchCli;

  try {
    await startWeb(forwardedArgv, { cwd: io.cwd, env: io.env });
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.stderr.write(`Web 工作台启动失败：${msg}\n`);
    return 1;
  }
}

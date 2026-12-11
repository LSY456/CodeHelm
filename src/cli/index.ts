#!/usr/bin/env node
/**
 * CodeHelm 统一 CLI 入口（Spec 009：IDE + Web + CLI 三端同核）。
 *
 * 构建产物：`out/cli/codehelm.js`（在 `.vscodeignore` 与 `scripts/checkPackage.js` 中排除出 VSIX，零扩展包体积增量）。
 *
 * 子命令：
 *  - `codehelm web [--workspace .] [--open]`
 *  - `codehelm run "<prompt>" [--plan|--dev] [--verify] [--json]`
 *  - `codehelm doctor [--workspace .] [--json] [--offline]`
 */
import { VSD_CODEHELM_VERSION } from '../../shared/version';
import { DOCTOR_HELP_TEXT, executeDoctorCommand, type DoctorCommandDeps } from './doctorCommand';
import { createDefaultCliIO, type CliIO } from './runtimeConfig';
import { executeRunCommand, RUN_HELP_TEXT, type RunCommandDeps } from './runCommand';
import { executeWebCommand, WEB_HELP_TEXT, type WebCommandDeps } from './webCommand';

export const CLI_MAIN_HELP_TEXT = `CodeHelm CLI v${VSD_CODEHELM_VERSION} — 轻量可控的本地 AI 编程 Harness（IDE · Web · CLI 三端同核）

用法:
  codehelm <命令> [选项]

核心命令:
  web      一键启动本地三栏 Web Harness 工作台
  run      终端无头流式执行 realAgent（支持 --plan / --dev / --verify / --json）
  doctor   一键体检模型配置与连通性、沙箱后端、Git Worktree、harness.json 与 hooks.json

全局选项:
  -h, --help      显示帮助信息（支持 codehelm help <web|run|doctor>）
  -v, --version   显示当前版本号

常用示例:
  codehelm web --workspace . --open
  codehelm run "梳理项目架构并给出模块清单" --plan
  codehelm run "修复类型报错并补充单测" --dev --verify
  codehelm run "检查安全边界" --plan --json
  codehelm doctor
`;

export interface CliDispatchDeps {
  web?: WebCommandDeps;
  run?: RunCommandDeps;
  doctor?: DoctorCommandDeps;
}

function writeSubcommandHelp(topic: string | undefined, io: CliIO): number {
  if (!topic) {
    io.stdout.write(CLI_MAIN_HELP_TEXT);
    return 0;
  }
  switch (topic) {
    case 'web':
      io.stdout.write(WEB_HELP_TEXT);
      return 0;
    case 'run':
      io.stdout.write(RUN_HELP_TEXT);
      return 0;
    case 'doctor':
      io.stdout.write(DOCTOR_HELP_TEXT);
      return 0;
    default:
      io.stderr.write(`未知帮助主题：${topic}\n使用 "codehelm --help" 查看可用命令。\n`);
      return 2;
  }
}

export async function runCli(
  argv: string[],
  io: CliIO = createDefaultCliIO(),
  deps?: CliDispatchDeps,
): Promise<number> {
  if (argv.length === 0) {
    io.stdout.write(CLI_MAIN_HELP_TEXT);
    return 0;
  }

  const [subcommand, ...rest] = argv;

  if (subcommand === '--help' || subcommand === '-h') {
    io.stdout.write(CLI_MAIN_HELP_TEXT);
    return 0;
  }

  if (subcommand === 'help') {
    return writeSubcommandHelp(rest[0], io);
  }

  if (subcommand === '--version' || subcommand === '-v' || subcommand === 'version') {
    io.stdout.write(`codehelm v${VSD_CODEHELM_VERSION}\n`);
    return 0;
  }

  switch (subcommand) {
    case 'web':
      return executeWebCommand(rest, io, deps?.web);
    case 'run':
      return executeRunCommand(rest, io, deps?.run);
    case 'doctor':
      return executeDoctorCommand(rest, io, deps?.doctor);
    default: {
      const label = subcommand.startsWith('-')
        ? `未知全局选项：${subcommand}`
        : `未知命令：${subcommand}`;
      io.stderr.write(`${label}\n使用 "codehelm --help" 查看可用命令。\n`);
      return 2;
    }
  }
}

if (typeof require !== 'undefined' && require.main === module && !process.env.VITEST) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[codehelm] fatal: ${msg}\n`);
      process.exit(1);
    });
}

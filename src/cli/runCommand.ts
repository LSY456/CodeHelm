/**
 * `codehelm run` 无头流式执行模块（Spec 009）。
 *
 * 与 VSCode 扩展 / 本地 Web 工作台共享同一套 Daemon Harness 内核：
 *  - `runRealAgent` 循环、只读/写入工具集与上下文压缩；
 *  - `.codehelm/harness.json`（受保护路径 `protectedPaths`、上下文文件、工程校验）；
 *  - `.codehelm/hooks.json`（fail-closed 声明式生命周期钩子）与 `ServiceRegistry`；
 *  - `TrustStore`、`MemoryStore`、`SessionSnapshotStore`、`TrajectoryStore`、`RepoMapIndex`、`CommandSandbox`。
 *
 * 无头安全门控（绝不阻塞等待 stdin，保障 CI / 脚本安全）：
 *  - 默认审慎模式（`cautious`）：只读工具与已信任命令可运行，一切写盘与未授权命令 fail-closed 拦截；
 *  - 计划模式（`--plan`）：仅暴露只读工具产出结构化计划后安全停机，零文件修改，退出码 `0`；
 *  - 开发模式（`--dev`）：自动放行安全只读/验证命令与非受保护路径补丁（落影子快照），命中 `protectedPaths` 一律 fail-closed 拒绝。
 */
import * as path from 'path';
import { codehelmDirPath, ensureCodeHelmDir } from '../../shared/codehelmDir';
import {
  EVENTS,
  type EventApprovalRequest,
  type EventFilePatchPending,
  type EventFilePatchResult,
  type EventMessageDelta,
  type EventPlanRequest,
  type EventSessionEnded,
  type EventSubagentEnded,
  type EventSubagentStarted,
  type EventToolExecuted,
  type EventToolStarted,
  type EventTrajectory,
} from '../../shared/protocol';
import type { AgentContext } from '../daemon/agent';
import { registerDeclarativeHooks } from '../daemon/declarativeHooks';
import { isProtectedPath, loadHarnessConfig } from '../daemon/harnessConfig';
import type { VerifyCheckResult } from '../daemon/harnessVerify';
import { MemoryStore } from '../daemon/memoryStore';
import { createKeywordFakeModel, createModel, withRetry, type ChatModel } from '../daemon/model';
import { isPathInside } from '../daemon/paths';
import { loadProjectRulesSection } from '../daemon/projectRules';
import { runRealAgent, type RealAgentConfig } from '../daemon/realAgent';
import { RepoMapIndex } from '../daemon/repoMap';
import { detectSandbox } from '../daemon/sandbox';
import { withChangedFiles } from '../daemon/server';
import { resolvePathWithin } from '../daemon/serverGuards';
import { ServiceRegistry } from '../daemon/serviceRegistry';
import { SessionSnapshotStore } from '../daemon/sessionSnapshot';
import { MAX_RANGE_FILE_BYTES, readTextCapped, type CommandRunner } from '../daemon/tools';
import { TrajectoryStore } from '../daemon/trajectoryStore';
import { TrustStore } from '../daemon/trust';
import type { UserConfigProvider } from '../daemon/userConfig';
import { runWorkspaceVerifyChecks, validateWorkspaceDirectory } from '../daemon/webWorkspaceOps';
import { createDefaultCliIO, resolveCliModelConfig, type CliIO } from './runtimeConfig';

const MAX_READ_BYTES = 1024 * 1024;
const MIN_CLI_TOOL_ROUNDS = 1;
const MAX_CLI_TOOL_ROUNDS = 50;
const MIN_CLI_CONTEXT_TOKENS = 256;
const MAX_CLI_CONTEXT_TOKENS = 2_000_000;
const MIN_CLI_TEMPERATURE = 0;
const MAX_CLI_TEMPERATURE = 2;

export type RunExecutionMode = 'cautious' | 'plan' | 'dev';

export interface ParsedRunArgs {
  prompt: string;
  plan: boolean;
  dev: boolean;
  mode: RunExecutionMode;
  verify: boolean;
  json: boolean;
  ndjson: boolean;
  workspaces: string[];
  model?: string;
  baseURL?: string;
  provider?: UserConfigProvider;
  preset?: string;
  apiKey?: string;
  maxToolRounds?: number;
  maxContextTokens?: number;
  temperature?: number;
  fakeModel: boolean;
  help: boolean;
}

export type ParseRunArgsResult =
  { ok: true; args: ParsedRunArgs } | { ok: false; error: string; json: boolean };

export interface RunCommandDeps {
  model?: ChatModel;
  commandRunner?: CommandRunner;
  verifyRunner?: CommandRunner;
}

export interface RunTokensSummary {
  prompt: number;
  completion: number;
  total: number;
  cached: number;
  estimated: boolean;
}

export interface RunVerifySummary {
  ok: boolean;
  results: VerifyCheckResult[];
  digest: string;
}

export interface RunJsonPayload {
  ok: boolean;
  sessionId: string;
  mode: RunExecutionMode;
  workspaceRoot: string;
  endReason: 'completed' | 'canceled' | 'error';
  output: string;
  plan?: string;
  changedFiles: number;
  toolCalls: number;
  tokens: RunTokensSummary;
  verify?: RunVerifySummary;
  warnings: string[];
  durationMs: number;
  error?: string;
}

export const RUN_HELP_TEXT = `用法：
  codehelm run "<prompt>" [options]

执行模式（互斥，默认审慎模式）：
  --plan                     只读计划模式：仅使用只读工具调研并输出计划，不修改任何文件
  --dev                      自动开发模式：自动放行只读/验证命令与非受保护路径补丁（自动留存回滚快照）

校验与输出选项：
  --verify                   Agent 运行完成后执行工作区确定性校验（非 --plan 模式生效）
  --json                     仅向 stdout 输出单行结构化 JSON 结果（便于 CI / 脚本解析）
  --ndjson                   以 NDJSON（每行一条事件 JSON）流式输出完整运行事件到 stdout

工作区与模型选项：
  -w, --workspace <dir>      指定工作区根目录（可重复指定多根，第一个为主根；默认当前目录）
  --prompt <text>            显式指定提示词文本（等价于位置参数 <prompt>）
  --model <id>               覆盖模型 ID（如 deepseek-flash / claude-sonnet-4-20250514）
  --base-url <url>           覆盖模型 API Base URL
  --provider <name>          指定协议通道：openai | anthropic | auto
  --preset <id>              指定服务商预设 ID
  --api-key <key>            覆盖本次调用的 API Key（推荐使用环境变量 CODEHELM_API_KEY）
  --max-rounds <n>           工具调用最大轮数（1–50）
  --max-context-tokens <n>   上下文 Token 预算（256–2000000）
  --temperature <n>          采样温度（0–2）
  --fake-model               使用离线关键字假模型（用于本地集成冒烟，不发起网络请求）
  -h, --help                 显示本帮助信息

退出码：
  0  运行成功（含 --verify 全部通过）
  1  模型未配置、运行失败或 --verify 校验未通过
  2  命令行参数错误
`;

const VALUE_FLAGS = new Set([
  '--prompt',
  '--workspace',
  '-w',
  '--model',
  '--base-url',
  '--provider',
  '--preset',
  '--api-key',
  '--max-rounds',
  '--max-context-tokens',
  '--temperature',
]);

function detectJsonFlag(argv: readonly string[]): boolean {
  for (const token of argv) {
    if (token === '--') break;
    if (token === '--json') return true;
  }
  return false;
}

function splitFlagToken(token: string): { flag: string; inlineValue?: string } {
  if (!token.startsWith('--')) return { flag: token };
  const eqIdx = token.indexOf('=');
  if (eqIdx === -1) return { flag: token };
  return {
    flag: token.slice(0, eqIdx),
    inlineValue: token.slice(eqIdx + 1),
  };
}

/**
 * 解析 `codehelm run` 命令行参数。
 * 非法选项、互斥冲突、缺少 `<prompt>` 或数值越界时返回 `{ ok: false, error, json }`（对应退出码 2）。
 */
export function parseRunArgs(argv: string[]): ParseRunArgsResult {
  const jsonHint = detectJsonFlag(argv);
  let explicitPrompt: string | undefined;
  const positionals: string[] = [];
  const workspaces: string[] = [];

  let plan = false;
  let dev = false;
  let verify = false;
  let json = false;
  let ndjson = false;
  let fakeModel = false;
  let help = false;

  let model: string | undefined;
  let baseURL: string | undefined;
  let provider: UserConfigProvider | undefined;
  let preset: string | undefined;
  let apiKey: string | undefined;
  let maxToolRounds: number | undefined;
  let maxContextTokens: number | undefined;
  let temperature: number | undefined;

  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (afterDoubleDash) {
      positionals.push(raw);
      continue;
    }
    if (raw === '--') {
      afterDoubleDash = true;
      continue;
    }

    const { flag, inlineValue } = splitFlagToken(raw);

    const readValue = (): { ok: true; value: string } | { ok: false; error: string } => {
      if (inlineValue !== undefined) {
        return { ok: true, value: inlineValue };
      }
      if (i + 1 >= argv.length) {
        return { ok: false, error: `参数 ${flag} 缺少取值` };
      }
      i += 1;
      return { ok: true, value: argv[i] };
    };

    if (inlineValue !== undefined && !VALUE_FLAGS.has(flag)) {
      if (
        flag === '--plan' ||
        flag === '--dev' ||
        flag === '--verify' ||
        flag === '--json' ||
        flag === '--ndjson' ||
        flag === '--fake-model' ||
        flag === '--help'
      ) {
        return { ok: false, error: `布尔开关 ${flag} 不接受参数值`, json: jsonHint || json };
      }
      return { ok: false, error: `未知参数：${flag}`, json: jsonHint || json };
    }

    switch (flag) {
      case '--help':
      case '-h':
        help = true;
        break;
      case '--plan':
        plan = true;
        break;
      case '--dev':
        dev = true;
        break;
      case '--verify':
        verify = true;
        break;
      case '--json':
        json = true;
        break;
      case '--ndjson':
        ndjson = true;
        break;
      case '--fake-model':
        fakeModel = true;
        break;
      case '--prompt': {
        const v = readValue();
        if (!v.ok) return { ok: false, error: v.error, json: jsonHint || json };
        if (!v.value.trim()) {
          return { ok: false, error: '参数 --prompt 不能为空', json: jsonHint || json };
        }
        explicitPrompt = v.value;
        break;
      }
      case '--workspace':
      case '-w': {
        const v = readValue();
        if (!v.ok) return { ok: false, error: v.error, json: jsonHint || json };
        const trimmed = v.value.trim();
        if (!trimmed) {
          return { ok: false, error: `参数 ${flag} 不能为空`, json: jsonHint || json };
        }
        workspaces.push(trimmed);
        break;
      }
      case '--model': {
        const v = readValue();
        if (!v.ok) return { ok: false, error: v.error, json: jsonHint || json };
        const trimmed = v.value.trim();
        if (!trimmed) {
          return { ok: false, error: '参数 --model 不能为空', json: jsonHint || json };
        }
        model = trimmed;
        break;
      }
      case '--base-url': {
        const v = readValue();
        if (!v.ok) return { ok: false, error: v.error, json: jsonHint || json };
        const trimmed = v.value.trim();
        if (!trimmed) {
          return { ok: false, error: '参数 --base-url 不能为空', json: jsonHint || json };
        }
        baseURL = trimmed;
        break;
      }
      case '--provider': {
        const v = readValue();
        if (!v.ok) return { ok: false, error: v.error, json: jsonHint || json };
        const normalized = v.value.trim().toLowerCase();
        if (normalized !== 'openai' && normalized !== 'anthropic' && normalized !== 'auto') {
          return {
            ok: false,
            error: `参数 --provider 仅支持 openai | anthropic | auto（收到：${v.value}）`,
            json: jsonHint || json,
          };
        }
        provider = normalized;
        break;
      }
      case '--preset': {
        const v = readValue();
        if (!v.ok) return { ok: false, error: v.error, json: jsonHint || json };
        const trimmed = v.value.trim();
        if (!trimmed) {
          return { ok: false, error: '参数 --preset 不能为空', json: jsonHint || json };
        }
        preset = trimmed;
        break;
      }
      case '--api-key': {
        const v = readValue();
        if (!v.ok) return { ok: false, error: v.error, json: jsonHint || json };
        const trimmed = v.value.trim();
        if (!trimmed) {
          return { ok: false, error: '参数 --api-key 不能为空', json: jsonHint || json };
        }
        apiKey = trimmed;
        break;
      }
      case '--max-rounds': {
        const v = readValue();
        if (!v.ok) return { ok: false, error: v.error, json: jsonHint || json };
        const rawNum = v.value.trim();
        const n = rawNum === '' ? Number.NaN : Number(rawNum);
        if (!Number.isInteger(n) || n < MIN_CLI_TOOL_ROUNDS || n > MAX_CLI_TOOL_ROUNDS) {
          return {
            ok: false,
            error: `参数 --max-rounds 必须为 ${MIN_CLI_TOOL_ROUNDS}–${MAX_CLI_TOOL_ROUNDS} 之间的整数（收到：${v.value}）`,
            json: jsonHint || json,
          };
        }
        maxToolRounds = n;
        break;
      }
      case '--max-context-tokens': {
        const v = readValue();
        if (!v.ok) return { ok: false, error: v.error, json: jsonHint || json };
        const rawNum = v.value.trim();
        const n = rawNum === '' ? Number.NaN : Number(rawNum);
        if (!Number.isInteger(n) || n < MIN_CLI_CONTEXT_TOKENS || n > MAX_CLI_CONTEXT_TOKENS) {
          return {
            ok: false,
            error: `参数 --max-context-tokens 必须为 ${MIN_CLI_CONTEXT_TOKENS}–${MAX_CLI_CONTEXT_TOKENS} 之间的整数（收到：${v.value}）`,
            json: jsonHint || json,
          };
        }
        maxContextTokens = n;
        break;
      }
      case '--temperature': {
        const v = readValue();
        if (!v.ok) return { ok: false, error: v.error, json: jsonHint || json };
        const rawNum = v.value.trim();
        const n = rawNum === '' ? Number.NaN : Number(rawNum);
        if (!Number.isFinite(n) || n < MIN_CLI_TEMPERATURE || n > MAX_CLI_TEMPERATURE) {
          return {
            ok: false,
            error: `参数 --temperature 必须为 ${MIN_CLI_TEMPERATURE}–${MAX_CLI_TEMPERATURE} 之间的数字（收到：${v.value}）`,
            json: jsonHint || json,
          };
        }
        temperature = n;
        break;
      }
      default: {
        if (raw.startsWith('-') && raw !== '-') {
          return { ok: false, error: `未知参数：${raw}`, json: jsonHint || json };
        }
        positionals.push(raw);
        break;
      }
    }
  }

  const mode: RunExecutionMode = plan ? 'plan' : dev ? 'dev' : 'cautious';

  if (help) {
    return {
      ok: true,
      args: {
        prompt: (explicitPrompt ?? positionals.join(' ')).trim(),
        plan,
        dev,
        mode,
        verify,
        json,
        ndjson,
        workspaces,
        model,
        baseURL,
        provider,
        preset,
        apiKey,
        maxToolRounds,
        maxContextTokens,
        temperature,
        fakeModel,
        help: true,
      },
    };
  }

  if (plan && dev) {
    return {
      ok: false,
      error: '--plan 与 --dev 互斥，不能同时指定（--plan 为只读计划模式，--dev 为自动开发模式）',
      json,
    };
  }

  if (json && ndjson) {
    return {
      ok: false,
      error: '--json 与 --ndjson 互斥，不能同时指定',
      json: true,
    };
  }

  if (explicitPrompt !== undefined && positionals.length > 0) {
    return {
      ok: false,
      error: '已通过 --prompt 指定提示词，不能再同时传入位置参数',
      json,
    };
  }

  const prompt = (explicitPrompt ?? positionals.join(' ')).trim();
  if (!prompt) {
    return {
      ok: false,
      error: '缺少提示词 <prompt>（用法：codehelm run "<prompt>" [options]，查看帮助请用 --help）',
      json,
    };
  }

  return {
    ok: true,
    args: {
      prompt,
      plan,
      dev,
      mode,
      verify,
      json,
      ndjson,
      workspaces,
      model,
      baseURL,
      provider,
      preset,
      apiKey,
      maxToolRounds,
      maxContextTokens,
      temperature,
      fakeModel,
      help: false,
    },
  };
}

function summarizeToolInput(tool: string, input: Record<string, unknown>): string {
  const pick =
    (typeof input.path === 'string' && input.path) ||
    (typeof input.command === 'string' && input.command) ||
    (typeof input.pattern === 'string' && input.pattern) ||
    (typeof input.task === 'string' && input.task) ||
    '';
  if (!pick) return tool === 'verify_checks' ? ' (verify)' : '';
  const singleLine = pick.replace(/\s+/g, ' ').trim();
  const clipped = singleLine.length > 80 ? `${singleLine.slice(0, 77)}...` : singleLine;
  return ` ${clipped}`;
}

function firstLineClipped(text: string | undefined, maxLen = 120): string {
  if (!text) return '';
  const line =
    text
      .split(/\r?\n/)
      .find((l) => l.trim().length > 0)
      ?.trim() ?? '';
  if (!line) return '';
  return line.length > maxLen ? `${line.slice(0, maxLen - 3)}...` : line;
}

function formatPatchDisplayPath(roots: readonly string[], targetPath: string): string {
  for (const root of roots) {
    if (isPathInside(root, targetPath)) {
      const rel = path.relative(root, targetPath).replace(/\\/g, '/');
      if (rel && !rel.startsWith('..')) return rel;
    }
  }
  return targetPath;
}

function checkProtectedAcrossRoots(
  roots: readonly string[],
  targetPath: string,
  protectedPatterns: string[] | undefined,
): { insideAnyRoot: boolean; hitProtected: boolean; matchedRel?: string } {
  let insideAnyRoot = false;
  const patterns = protectedPatterns ?? [];
  for (const root of roots) {
    if (!isPathInside(root, targetPath)) continue;
    insideAnyRoot = true;
    const rel = path.relative(root, targetPath).replace(/\\/g, '/');
    if (patterns.length > 0 && isProtectedPath(rel, patterns)) {
      return { insideAnyRoot: true, hitProtected: true, matchedRel: rel };
    }
  }
  return { insideAnyRoot, hitProtected: false };
}

function writeCliError(io: CliIO, message: string, jsonMode: boolean, ndjsonMode = false): void {
  if (jsonMode) {
    io.stdout.write(JSON.stringify({ ok: false, error: message }) + '\n');
  } else if (ndjsonMode) {
    io.stdout.write(
      JSON.stringify({
        event: EVENTS.Error,
        method: EVENTS.Error,
        params: { message },
        ts: Date.now(),
      }) + '\n',
    );
  } else {
    io.stderr.write(`[codehelm] ${message}\n`);
  }
}

/**
 * 执行无头 `codehelm run` 命令，返回进程退出码（`0` 成功、`1` 运行/校验失败、`2` 参数非法）。
 */
export async function executeRunCommand(
  argv: string[],
  io: CliIO = createDefaultCliIO(),
  deps?: RunCommandDeps,
): Promise<number> {
  const parsed = parseRunArgs(argv);
  if (!parsed.ok) {
    writeCliError(io, parsed.error, parsed.json);
    return 2;
  }

  const args = parsed.args;
  if (args.help) {
    io.stdout.write(RUN_HELP_TEXT.endsWith('\n') ? RUN_HELP_TEXT : `${RUN_HELP_TEXT}\n`);
    return 0;
  }

  const rawWorkspaces = args.workspaces.length > 0 ? args.workspaces : [io.cwd];
  const roots: string[] = [];
  const seenRoots = new Set<string>();
  for (const rawDir of rawWorkspaces) {
    const candidate = path.isAbsolute(rawDir) ? rawDir : path.resolve(io.cwd, rawDir);
    const validated = validateWorkspaceDirectory(candidate);
    if (!validated.ok) {
      writeCliError(io, validated.notice, args.json, args.ndjson);
      return 2;
    }
    const dedupKey =
      process.platform === 'win32' ? validated.resolved.toLowerCase() : validated.resolved;
    if (!seenRoots.has(dedupKey)) {
      seenRoots.add(dedupKey);
      roots.push(validated.resolved);
    }
  }
  const primaryRoot = roots[0];

  const cfg = resolveCliModelConfig(
    {
      apiKey: args.apiKey,
      model: args.model,
      baseURL: args.baseURL,
      provider: args.provider,
      preset: args.preset,
      maxToolRounds: args.maxToolRounds,
      maxContextTokens: args.maxContextTokens,
      temperature: args.temperature,
      fakeModel: args.fakeModel,
    },
    {
      env: io.env,
      userConfigPath: io.userConfigPath,
    },
  );

  if (!deps?.model && !cfg.canRunRealModel) {
    const missingKeyMsg =
      '未配置可用的模型 API Key：请设置环境变量 CODEHELM_API_KEY、在 ~/.codehelm/config.json 中保存凭据，或运行 `codehelm doctor` 诊断模型配置。';
    if (args.json) {
      io.stdout.write(
        JSON.stringify({
          ok: false,
          mode: args.mode,
          workspaceRoot: primaryRoot,
          error: missingKeyMsg,
        }) + '\n',
      );
    } else if (args.ndjson) {
      io.stdout.write(
        JSON.stringify({
          event: EVENTS.Error,
          method: EVENTS.Error,
          params: { message: missingKeyMsg },
          ts: Date.now(),
        }) + '\n',
      );
    } else {
      io.stderr.write(`[codehelm] ${missingKeyMsg}\n`);
    }
    return 1;
  }

  const model: ChatModel =
    deps?.model ??
    (cfg.fakeModel
      ? createKeywordFakeModel()
      : withRetry(
          createModel({
            provider: cfg.provider,
            baseURL: cfg.baseURL,
            apiKey: cfg.apiKey,
            model: cfg.model,
          }),
        ));

  const startTime = Date.now();
  const sessionId = `cli_${startTime}_${Math.random().toString(36).slice(2, 8)}`;
  const streamMode = !args.json && !args.ndjson;

  ensureCodeHelmDir(codehelmDirPath(primaryRoot));
  const { sandbox } = detectSandbox(roots);
  const serviceRegistry = new ServiceRegistry();
  const loadedHarness = loadHarnessConfig(primaryRoot);
  const harnessConfig = loadedHarness.config;

  const trustStore = new TrustStore({
    file: path.join(primaryRoot, '.codehelm', 'trust.json'),
  });
  const memoryStore = new MemoryStore({
    file: path.join(primaryRoot, '.codehelm', 'memory.json'),
  });
  const snapshots = new SessionSnapshotStore({
    root: path.join(primaryRoot, '.codehelm', 'snapshots'),
    workspaceRoot: primaryRoot,
    workspaceRoots: roots,
  });
  const trajectoryStore = new TrajectoryStore(path.join(primaryRoot, '.codehelm', 'trajectory'));
  const repoMapIndex = new RepoMapIndex(roots);

  serviceRegistry.registerService(
    'trajectory',
    trajectoryStore,
    { kind: 'core', description: '持久化执行轨迹与脱敏缓冲', status: 'ready' },
    () => {
      trajectoryStore.close();
    },
  );
  serviceRegistry.registerService('trust', trustStore, {
    kind: 'core',
    description: '命令审批信任记忆白名单',
    status: 'ready',
  });
  serviceRegistry.registerService('memory', memoryStore, {
    kind: 'core',
    description: '跨会话长期记忆存储',
    status: 'ready',
  });
  serviceRegistry.registerService('snapshots', snapshots, {
    kind: 'core',
    description: '会话级影子快照与事务回滚',
    status: 'ready',
  });
  serviceRegistry.registerService('repoMap', repoMapIndex, {
    kind: 'core',
    description: '轻量代码库索引与符号地图',
    status: 'ready',
  });
  serviceRegistry.registerService('sandbox', sandbox, {
    kind: 'core',
    description: '命令执行沙箱',
    status: 'ready',
  });

  const loadedHooks = registerDeclarativeHooks(serviceRegistry, primaryRoot, {
    sandbox,
    commandRunner: deps?.commandRunner,
  });

  const warnings: string[] = [];
  const pushWarning = (msg: string): void => {
    warnings.push(msg);
    if (streamMode) {
      io.stderr.write(`[warn] ${msg}\n`);
    }
  };

  for (const w of loadedHarness.warnings) {
    pushWarning(`harness.json: ${w}`);
  }
  for (const w of loadedHooks.warnings) {
    pushWarning(`hooks.json: ${w}`);
  }

  let canceled = false;
  let stepCounter = 0;
  const cancelListeners = new Set<() => void>();

  const onSignal = (): void => {
    if (canceled) return;
    canceled = true;
    for (const fn of cancelListeners) {
      try {
        fn();
      } catch {
        // 忽略单个取消监听异常
      }
    }
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  let output = '';
  let streamedChars = 0;
  let lastStreamChar = '';
  let capturedPlan: string | undefined;
  let planFinished = false;
  let endReason: 'completed' | 'canceled' | 'error' = 'completed';
  let errorMessage: string | undefined;
  let toolCalls = 0;
  let tokenUsageCalls = 0;
  let sawPreciseTokens = false;
  const tokens: RunTokensSummary = {
    prompt: 0,
    completion: 0,
    total: 0,
    cached: 0,
    estimated: false,
  };
  let verifyResult: RunVerifySummary | undefined;

  const emitNdjson = (method: string, params: unknown): void => {
    if (!args.ndjson) return;
    io.stdout.write(JSON.stringify({ event: method, method, params, ts: Date.now() }) + '\n');
  };

  try {
    const ctx: AgentContext = {
      sessionId,
      workspaceRoot: primaryRoot,
      workspaceRoots: roots,
      notify: (method, params) => {
        if (method === EVENTS.MessageDelta) {
          if (planFinished) {
            return;
          }
          const p = params as EventMessageDelta;
          const delta = typeof p?.delta === 'string' ? p.delta : '';
          if (!delta) return;
          output += delta;
          if (streamMode) {
            io.stdout.write(delta);
            streamedChars += delta.length;
            lastStreamChar = delta[delta.length - 1];
          }
          emitNdjson(method, params);
          return;
        }

        if (method === EVENTS.ToolStarted) {
          const p = params as EventToolStarted;
          if (streamMode) {
            io.stderr.write(`[tool] ${p.tool}${summarizeToolInput(p.tool, p.input ?? {})}\n`);
          }
          emitNdjson(method, params);
          return;
        }

        if (method === EVENTS.ToolExecuted) {
          toolCalls += 1;
          const p = params as EventToolExecuted;
          if (streamMode && !p.ok) {
            const detail = firstLineClipped(p.output);
            io.stderr.write(`[tool] ${p.tool} 未通过${detail ? `：${detail}` : ''}\n`);
          }
          emitNdjson(method, params);
          return;
        }

        if (method === EVENTS.SubagentStarted) {
          const p = params as EventSubagentStarted;
          if (streamMode) {
            io.stderr.write(`[subagent] 启动：${firstLineClipped(p.task, 80)}\n`);
          }
          emitNdjson(method, params);
          return;
        }

        if (method === EVENTS.SubagentEnded) {
          const p = params as EventSubagentEnded;
          if (streamMode) {
            io.stderr.write(
              `[subagent] ${p.ok ? '完成' : '失败'}（${p.rounds} 轮，${p.toolCalls} 次只读调用）\n`,
            );
          }
          emitNdjson(method, params);
          return;
        }

        if (method === EVENTS.FilePatchResult) {
          const p = params as EventFilePatchResult;
          if (streamMode && p.applied) {
            io.stderr.write(`[patch] 已写入补丁（${p.patchId}）\n`);
          }
          emitNdjson(method, params);
          return;
        }

        if (method === EVENTS.Error) {
          const p = params as { message?: string };
          if (typeof p?.message === 'string' && p.message.trim()) {
            errorMessage = p.message.trim();
            if (streamMode) {
              io.stderr.write(`[error] ${errorMessage}\n`);
            }
          }
          emitNdjson(method, params);
          return;
        }

        if (method === EVENTS.Trajectory) {
          const rec = params as EventTrajectory;
          trajectoryStore.append(sessionId, rec);
          if (
            rec?.tokens &&
            typeof rec.tokens.total === 'number' &&
            Number.isFinite(rec.tokens.total) &&
            rec.tokens.total >= 0
          ) {
            tokenUsageCalls += 1;
            tokens.prompt += Number.isFinite(rec.tokens.prompt) ? (rec.tokens.prompt ?? 0) : 0;
            tokens.completion += Number.isFinite(rec.tokens.completion)
              ? (rec.tokens.completion ?? 0)
              : 0;
            tokens.total += rec.tokens.total;
            tokens.cached += Number.isFinite(rec.tokens.cached) ? (rec.tokens.cached ?? 0) : 0;
            if (rec.tokens.estimated === false) {
              sawPreciseTokens = true;
            }
            tokens.estimated = tokenUsageCalls > 0 && !sawPreciseTokens;
          }
          if (
            rec?.kind === 'system' &&
            typeof rec.detail === 'string' &&
            rec.detail.startsWith('扩展钩子警告：')
          ) {
            pushWarning(rec.detail);
          }
          emitNdjson(method, params);
          return;
        }

        if (method === EVENTS.SessionEnded) {
          const p = { ...(params as EventSessionEnded) };
          if (planFinished && !canceled && p.reason === 'canceled') {
            p.reason = 'completed';
          }
          endReason = p.reason ?? 'completed';
          if (p.error && !errorMessage) {
            errorMessage = p.error;
          }
          withChangedFiles(p, () => snapshots.count(sessionId));
          emitNdjson(method, p);
          return;
        }

        emitNdjson(method, params);
      },

      waitForUser: async (kind, snapshot) => {
        if (kind === 'plan') {
          const planSnap = snapshot as EventPlanRequest;
          capturedPlan = planSnap.plan;
          planFinished = true;
          return false;
        }

        if (kind === 'patch') {
          const patchSnap = snapshot as EventFilePatchPending;
          const displayPath = formatPatchDisplayPath(roots, patchSnap.path);
          if (!args.dev) {
            pushWarning(
              `审慎模式已拦截文件写入：${displayPath}（无头运行默认只读，如需自动落盘补丁请传入 --dev）`,
            );
            return false;
          }
          const protectCheck = checkProtectedAcrossRoots(
            roots,
            patchSnap.path,
            harnessConfig.protectedPaths,
          );
          if (!protectCheck.insideAnyRoot) {
            pushWarning(`已拦截越界路径写入：${patchSnap.path}`);
            return false;
          }
          if (protectCheck.hitProtected) {
            pushWarning(
              `已拦截受保护路径写入：${protectCheck.matchedRel ?? displayPath}（命中 .codehelm/harness.json protectedPaths）`,
            );
            return false;
          }
          return true;
        }

        // kind === 'approval'：走到此处的命令或长期记忆均未命中 TrustStore 或 --dev 安全白名单，无头模式一律 fail-closed 拒绝
        const approvalSnap = snapshot as EventApprovalRequest;
        if (approvalSnap.tool === 'bash_execute') {
          const cmd =
            typeof approvalSnap.input?.command === 'string'
              ? firstLineClipped(approvalSnap.input.command, 80)
              : 'bash_execute';
          pushWarning(
            `无头模式已拒绝需人工审批的命令：${cmd}（未命中信任白名单${args.dev ? '且不属于安全只读/验证命令' : '，只读验证命令可加 --dev'}）`,
          );
        } else {
          pushWarning(`无头模式已拒绝需人工确认的操作：${approvalSnap.tool}`);
        }
        return false;
      },

      isCanceled: () => canceled,
      nextStep: () => {
        stepCounter += 1;
        return stepCounter;
      },
      onCancel: (fn) => {
        cancelListeners.add(fn);
        return () => {
          cancelListeners.delete(fn);
        };
      },
      isTrusted: (command) => trustStore.matches(command),
      getProjectRulesSection: () => loadProjectRulesSection(primaryRoot),
      getRepoMapSection: (promptText, attPaths) =>
        repoMapIndex.build({
          prompt: promptText,
          attachmentPaths: attPaths,
        }),
      queryRepoMap: (subpath, maxChars) =>
        repoMapIndex.build({
          subpath,
          maxChars,
        }),
      getMemorySection: () => memoryStore.section(),
      saveMemory: (text) => {
        const r = memoryStore.add(text);
        if (!r.ok) return { ok: false, message: r.message };
        return r.persisted
          ? { ok: true, message: `已记入长期记忆：${r.entry.text}` }
          : {
              ok: true,
              message: `已在本会话生效，但写入 .codehelm/memory.json 失败，重启后不会保留：${r.entry.text}`,
            };
      },
      readFile: async (target, maxBytes) => {
        const cap = Math.min(maxBytes ?? MAX_READ_BYTES, MAX_RANGE_FILE_BYTES);
        const r = resolvePathWithin(roots, [], target);
        if ('error' in r) return undefined;
        try {
          const read = readTextCapped(r.resolved, cap);
          return read.truncated ? `${read.content}\n…[truncated]` : read.content;
        } catch {
          return undefined;
        }
      },
      recordSnapshot: (resolvedPath, originalContent, writtenContent) => {
        snapshots.record(sessionId, resolvedPath, originalContent, writtenContent);
      },
    };

    const agentConfig: RealAgentConfig = {
      model,
      sandbox,
      serviceRegistry,
      commandRunner: deps?.commandRunner,
      maxToolRounds: cfg.maxToolRounds,
      maxContextTokens: cfg.maxContextTokens,
      temperature: cfg.temperature,
    };

    await runRealAgent(
      ctx,
      {
        sessionId,
        prompt: args.prompt,
        planMode: args.plan,
        devMode: args.dev,
      },
      agentConfig,
    );

    if (planFinished && !canceled) {
      endReason = 'completed';
      if (!output && capturedPlan) {
        output = capturedPlan;
        if (streamMode) {
          io.stdout.write(capturedPlan);
          streamedChars += capturedPlan.length;
          lastStreamChar = capturedPlan[capturedPlan.length - 1];
        }
      }
      const endWarns = await serviceRegistry.runSessionEnd('completed');
      for (const w of endWarns) {
        pushWarning(`扩展钩子警告：${w}`);
      }
    }

    if (streamMode && streamedChars > 0 && lastStreamChar !== '\n') {
      io.stdout.write('\n');
    }

    const agentSucceeded = endReason === 'completed' && !canceled;

    if (args.verify && !args.plan && agentSucceeded) {
      verifyResult = await runWorkspaceVerifyChecks(
        primaryRoot,
        roots,
        undefined,
        deps?.verifyRunner ?? deps?.commandRunner,
      );
      if (verifyResult.results.length === 0) {
        pushWarning(
          '开启了 --verify，但未在 .codehelm/harness.json 或项目配置中探测到可执行的校验项',
        );
      }
      if (!args.json) {
        const digestLine = verifyResult.digest.endsWith('\n')
          ? verifyResult.digest
          : `${verifyResult.digest}\n`;
        io.stderr.write(digestLine);
      }
      emitNdjson('verify.completed', verifyResult);
    }

    const verifySucceeded =
      !args.verify || args.plan
        ? true
        : Boolean(verifyResult && verifyResult.results.length > 0 && verifyResult.ok);
    const ok = agentSucceeded && verifySucceeded;
    const changedFiles = snapshots.count(sessionId);
    const durationMs = Math.max(0, Date.now() - startTime);

    if (args.json) {
      const payload: RunJsonPayload = {
        ok,
        sessionId,
        mode: args.mode,
        workspaceRoot: primaryRoot,
        endReason,
        output,
        ...(capturedPlan ? { plan: capturedPlan } : {}),
        changedFiles,
        toolCalls,
        tokens,
        ...(verifyResult ? { verify: verifyResult } : {}),
        warnings,
        durationMs,
        ...(errorMessage ? { error: errorMessage } : {}),
      };
      io.stdout.write(JSON.stringify(payload) + '\n');
    }

    return ok ? 0 : 1;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const changedFiles = snapshots.count(sessionId);
    const durationMs = Math.max(0, Date.now() - startTime);
    if (args.json) {
      const payload: RunJsonPayload = {
        ok: false,
        sessionId,
        mode: args.mode,
        workspaceRoot: primaryRoot,
        endReason: 'error',
        output,
        ...(capturedPlan ? { plan: capturedPlan } : {}),
        changedFiles,
        toolCalls,
        tokens,
        ...(verifyResult ? { verify: verifyResult } : {}),
        warnings,
        durationMs,
        error: msg,
      };
      io.stdout.write(JSON.stringify(payload) + '\n');
    } else if (args.ndjson) {
      emitNdjson(EVENTS.Error, { message: msg });
    } else {
      io.stderr.write(`[error] ${msg}\n`);
    }
    return 1;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    trajectoryStore.flush();
    trajectoryStore.close();
    await serviceRegistry.disposeAll();
  }
}

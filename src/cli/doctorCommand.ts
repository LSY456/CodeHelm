/**
 * `codehelm doctor` 一键环境与安全配置体检模块（Spec 009）。
 *
 * 覆盖五维检查：
 *  1. model    — 模型配置合法性与远端/本地端点连通探测（绝不泄露 apiKey 明文）
 *  2. sandbox  — 命令执行沙箱后端检测（bwrap 命名空间隔离 vs process 应用层加固）
 *  3. worktree — Git Worktree 会话隔离就绪度与 registry.json 完整性
 *  4. harness  — .codehelm/harness.json 语法、schema 与 verify 命令安全策略校验
 *  5. hooks    — .codehelm/hooks.json 声明式钩子 fail-closed 安全校验
 */
import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { MAX_ACTIVE_WORKTREES, type WorktreeStatus } from '../../shared/protocol';
import { DECLARATIVE_HOOKS_REL_PATH, loadDeclarativeHooks } from '../daemon/declarativeHooks';
import { HARNESS_CONFIG_REL_PATH, loadHarnessConfig } from '../daemon/harnessConfig';
import { detectVerifyCommands } from '../daemon/harnessVerify';
import { assertPathInside } from '../daemon/paths';
import { detectSandbox } from '../daemon/sandbox';
import { evaluateCommandPolicy, readTextCapped } from '../daemon/tools';
import type { UserConfigProvider } from '../daemon/userConfig';
import { modelEndpointCandidates, parseModelIds } from '../modelCatalog';
import { fetchModelIds, type FetchLike } from '../modelCatalogFetch';
import {
  createDefaultCliIO,
  describeApiKeySource,
  resolveCliModelConfig,
  type CliIO,
  type CliModelFlagOverrides,
  type ResolvedCliModelConfig,
} from './runtimeConfig';

export const DOCTOR_PROBE_TIMEOUT_MS = 5_000;
const GIT_EXEC_TIMEOUT_MS = 10_000;
const MAX_REGISTRY_FILE_BYTES = 256 * 1024;
const MAX_HOOKS_RAW_BYTES = 64 * 1024;

export const DOCTOR_HELP_TEXT = `用法: codehelm doctor [选项]

对当前工作区与模型运行环境执行五维健康体检（模型连通性、命令沙箱、Git Worktree、Harness 配置、声明式钩子）。

选项:
  -w, --workspace <dir>                 指定目标工作区目录（默认当前目录）
      --json                            以结构化 JSON 输出体检报告
      --offline                         离线模式（仅校验本地配置合法性，跳过网络连通探测）
      --provider <openai|anthropic|auto> 覆盖模型协议类型
      --preset <id>                     覆盖模型服务商预设（如 deepseek / ollama / anthropic）
      --base-url <url>                  覆盖模型 API Base URL
      --model <id>                      覆盖模型名称
      --api-key <key>                   覆盖本次探测使用的 API Key（输出全程脱敏）
  -h, --help                            显示本帮助信息

退出码:
  0  全部检查通过（或仅存在警告）
  1  存在至少一项失败（fail）检查
  2  命令行参数非法
`;

export type DoctorCheckId = 'model' | 'sandbox' | 'worktree' | 'harness' | 'hooks';
export type DoctorCheckStatus = 'pass' | 'warn' | 'fail';

export interface DoctorCheckResult {
  id: DoctorCheckId;
  label: string;
  status: DoctorCheckStatus;
  summary: string;
  details: string[];
}

export interface DoctorSummaryCounts {
  pass: number;
  warn: number;
  fail: number;
}

export interface DoctorReport {
  ok: boolean;
  workspaceRoot: string;
  summary: DoctorSummaryCounts;
  checks: DoctorCheckResult[];
}

export interface GitExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface DoctorCommandDeps {
  fetchImpl?: typeof fetch | FetchLike;
  detectSandboxFn?: typeof detectSandbox;
  gitExec?: (args: string[], cwd: string) => GitExecResult;
}

export interface DoctorCliArgs {
  workspace?: string;
  json: boolean;
  offline: boolean;
  help: boolean;
  apiKey?: string;
  baseURL?: string;
  provider?: UserConfigProvider;
  model?: string;
  preset?: string;
}

export type ParseDoctorArgsResult =
  { ok: true; args: DoctorCliArgs } | { ok: false; error: string; json: boolean };

export interface RunDoctorChecksOptions {
  workspaceRoot: string;
  offline?: boolean;
  apiKey?: string;
  baseURL?: string;
  provider?: UserConfigProvider;
  model?: string;
  preset?: string;
  modelFlags?: CliModelFlagOverrides;
  env?: NodeJS.ProcessEnv;
  userConfigPath?: string;
  deps?: DoctorCommandDeps;
}

const VALUE_FLAGS = new Set([
  '--workspace',
  '-w',
  '--api-key',
  '--base-url',
  '--provider',
  '--model',
  '--preset',
]);

const BOOLEAN_FLAGS = new Set(['--json', '--offline', '--help', '-h']);

const VALID_PROVIDERS = new Set<UserConfigProvider>(['openai', 'anthropic', 'auto']);

const VALID_WORKTREE_STATUSES = new Set<WorktreeStatus>([
  'active',
  'conflict',
  'merged',
  'discarded',
  'orphaned',
]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isKnownFlagToken(token: string): boolean {
  if (BOOLEAN_FLAGS.has(token) || VALUE_FLAGS.has(token)) return true;
  if (token.startsWith('--')) {
    const eq = token.indexOf('=');
    const key = eq >= 0 ? token.slice(0, eq) : token;
    return BOOLEAN_FLAGS.has(key) || VALUE_FLAGS.has(key);
  }
  return false;
}

/**
 * 解析 `codehelm doctor` CLI 参数。
 */
export function parseDoctorArgs(argv: string[]): ParseDoctorArgsResult {
  const jsonHint = argv.some((a) => a === '--json');
  const args: DoctorCliArgs = {
    json: false,
    offline: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === '--json') {
      args.json = true;
      continue;
    }
    if (raw === '--offline') {
      args.offline = true;
      continue;
    }
    if (raw === '--help' || raw === '-h') {
      args.help = true;
      continue;
    }

    let flag = raw;
    let inlineValue: string | undefined;
    if (raw.startsWith('--') && raw.includes('=')) {
      const eqIdx = raw.indexOf('=');
      flag = raw.slice(0, eqIdx);
      inlineValue = raw.slice(eqIdx + 1);
    }

    if (VALUE_FLAGS.has(flag)) {
      let val: string | undefined;
      if (inlineValue !== undefined) {
        val = inlineValue;
      } else {
        const next = argv[i + 1];
        if (next === undefined || isKnownFlagToken(next) || next.startsWith('--')) {
          return { ok: false, error: `参数 ${flag} 缺少取值`, json: args.json || jsonHint };
        }
        val = next;
        i += 1;
      }

      const trimmed = val.trim();
      if (!trimmed) {
        return { ok: false, error: `参数 ${flag} 取值不能为空`, json: args.json || jsonHint };
      }

      switch (flag) {
        case '--workspace':
        case '-w':
          args.workspace = trimmed;
          break;
        case '--api-key':
          args.apiKey = trimmed;
          break;
        case '--base-url':
          args.baseURL = trimmed;
          break;
        case '--provider': {
          const normalized = trimmed.toLowerCase() as UserConfigProvider;
          if (!VALID_PROVIDERS.has(normalized)) {
            return {
              ok: false,
              error: '参数 --provider 取值无效（仅支持 openai | anthropic | auto）',
              json: args.json || jsonHint,
            };
          }
          args.provider = normalized;
          break;
        }
        case '--model':
          args.model = trimmed;
          break;
        case '--preset':
          args.preset = trimmed;
          break;
      }
      continue;
    }

    const safeToken = raw.startsWith('--api-key=') ? '--api-key=<REDACTED>' : raw;
    return {
      ok: false,
      error: raw.startsWith('-') ? `未知选项: ${safeToken}` : `不接受位置参数: ${safeToken}`,
      json: args.json || jsonHint,
    };
  }

  return { ok: true, args };
}

/** 从任意字符串中抹除密钥明文，防止上游异常或错误配置回显泄露密钥。 */
function redactSecret(text: string, secret?: string): string {
  if (!secret || !text) return text;
  const trimmed = secret.trim();
  if (!trimmed) return text;
  let out = text.split(secret).join('[REDACTED]');
  if (trimmed !== secret) {
    out = out.split(trimmed).join('[REDACTED]');
  }
  return out;
}

/** 脱敏展示 URL（剥离 userinfo 与 query/hash，并执行密钥替换）。 */
function formatSafeUrl(rawUrl: string, secret?: string): string {
  try {
    const u = new URL(rawUrl);
    u.username = '';
    u.password = '';
    u.search = '';
    u.hash = '';
    return redactSecret(u.toString().replace(/\/+$/, ''), secret);
  } catch {
    return redactSecret(rawUrl, secret);
  }
}

function parseValidHttpUrl(rawUrl: string): URL | null {
  if (!rawUrl) return null;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.hostname) return null;
    return u;
  } catch {
    return null;
  }
}

function buildModelMetaDetails(cfg: ResolvedCliModelConfig): string[] {
  const safeBase = formatSafeUrl(cfg.baseURL, cfg.apiKey);
  return [
    `provider: ${cfg.provider} | preset: ${cfg.preset}`,
    `baseURL: ${safeBase}`,
    `model: ${cfg.model}`,
    `apiKey: ${describeApiKeySource(cfg)}`,
  ];
}

function sanitizeCheckResult(result: DoctorCheckResult, secret?: string): DoctorCheckResult {
  if (!secret) return result;
  return {
    ...result,
    summary: redactSecret(result.summary, secret),
    details: result.details.map((d) => redactSecret(d, secret)),
  };
}

async function probeAnthropicEndpoint(
  cfg: ResolvedCliModelConfig,
  fetchImpl?: typeof fetch | FetchLike,
): Promise<DoctorCheckResult> {
  const label = '模型配置与连通性';
  const metaDetails = buildModelMetaDetails(cfg);
  const doFetch = (fetchImpl ?? globalThis.fetch) as FetchLike | undefined;
  if (typeof doFetch !== 'function') {
    return {
      id: 'model',
      label,
      status: 'fail',
      summary: '当前运行环境缺少 fetch 实现，无法探测 Anthropic 端点',
      details: metaDetails,
    };
  }

  const normalizedBase = cfg.baseURL.replace(/\/+$/, '').replace(/\/v1$/i, '');
  const endpoint = `${normalizedBase}/v1/models`;
  const safeEndpoint = formatSafeUrl(endpoint, cfg.apiKey);
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'anthropic-version': '2023-06-01',
  };
  if (cfg.apiKey) {
    headers['x-api-key'] = cfg.apiKey;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOCTOR_PROBE_TIMEOUT_MS);
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await doFetch(endpoint, { headers, signal: controller.signal });
  } catch (err) {
    const name = (err as { name?: unknown } | null)?.name;
    const isTimeout = name === 'AbortError' || name === 'TimeoutError';
    const reason = isTimeout
      ? `请求超时（>${DOCTOR_PROBE_TIMEOUT_MS}ms）`
      : `网络连接失败（${err instanceof Error ? err.message : String(err)}）`;
    return {
      id: 'model',
      label,
      status: 'fail',
      summary: `Anthropic 端点连通探测失败：${reason}`,
      details: [...metaDetails, `endpoint: ${safeEndpoint}`],
    };
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 200 || res.ok) {
    let modelHint = `endpoint: ${safeEndpoint} (HTTP ${res.status})`;
    try {
      const payload = await res.json();
      const ids = parseModelIds(payload);
      if (ids.length > 0) {
        modelHint = `endpoint: ${safeEndpoint} (HTTP ${res.status}，返回 ${ids.length} 个模型)`;
      }
    } catch {
      // Anthropic 连通性以 HTTP 200 为准，忽略可选响应体解析异常
    }
    return {
      id: 'model',
      label,
      status: 'pass',
      summary: `Anthropic 端点连通正常（model: ${cfg.model}）`,
      details: [...metaDetails, modelHint],
    };
  }

  let statusReason = `HTTP ${res.status}`;
  if (res.status === 401) {
    statusReason = 'HTTP 401（鉴权失败，请检查 API Key 是否有效）';
  } else if (res.status === 403) {
    statusReason = 'HTTP 403（访问被拒绝，请检查账号权限或网关策略）';
  }

  return {
    id: 'model',
    label,
    status: 'fail',
    summary: `Anthropic 端点连通探测失败：${statusReason}`,
    details: [...metaDetails, `endpoint: ${safeEndpoint}`],
  };
}

async function checkModel(
  cfg: ResolvedCliModelConfig,
  offline: boolean,
  fetchImpl?: typeof fetch | FetchLike,
): Promise<DoctorCheckResult> {
  const label = '模型配置与连通性';
  const validUrl = parseValidHttpUrl(cfg.baseURL);
  if (!validUrl) {
    return sanitizeCheckResult(
      {
        id: 'model',
        label,
        status: 'fail',
        summary: `非法的模型 baseURL（仅支持 http:// 或 https://）：${redactSecret(cfg.baseURL, cfg.apiKey)}`,
        details: [
          `provider: ${cfg.provider} | preset: ${cfg.preset}`,
          `model: ${cfg.model}`,
          `apiKey: ${describeApiKeySource(cfg)}`,
        ],
      },
      cfg.apiKey,
    );
  }

  const metaDetails = buildModelMetaDetails(cfg);

  if (!cfg.hasApiKey && !cfg.isLoopback) {
    return sanitizeCheckResult(
      {
        id: 'model',
        label,
        status: 'warn',
        summary: '未配置 API Key（当前仅支持演示模式或切换本机 Ollama）',
        details: [
          ...metaDetails,
          '可通过 ~/.codehelm/config.json 或环境变量 CODEHELM_API_KEY（及 DEEPSEEK_API_KEY / ANTHROPIC_API_KEY / OPENAI_API_KEY）配置密钥',
        ],
      },
      cfg.apiKey,
    );
  }

  if (offline) {
    return sanitizeCheckResult(
      {
        id: 'model',
        label,
        status: 'pass',
        summary: `离线模式：模型配置合法，已跳过网络连通探测（${cfg.model}）`,
        details: [...metaDetails, 'mode: offline（未发起远端请求）'],
      },
      cfg.apiKey,
    );
  }

  if (cfg.provider === 'anthropic') {
    const res = await probeAnthropicEndpoint(cfg, fetchImpl);
    return sanitizeCheckResult(res, cfg.apiKey);
  }

  const candidates = modelEndpointCandidates(cfg.baseURL);
  const fetched = await fetchModelIds({
    candidates,
    apiKey: cfg.apiKey || undefined,
    timeoutMs: DOCTOR_PROBE_TIMEOUT_MS,
    fetchImpl: fetchImpl as FetchLike | undefined,
  });

  if (!fetched.ok) {
    const failParts = [fetched.failure ?? 'network', fetched.detail].filter(Boolean).join(': ');
    const endpointDetail = fetched.endpoint
      ? [`endpoint: ${formatSafeUrl(fetched.endpoint, cfg.apiKey)}`]
      : [];
    return sanitizeCheckResult(
      {
        id: 'model',
        label,
        status: 'fail',
        summary: `模型端点连通探测失败（${failParts}）`,
        details: [
          ...metaDetails,
          ...endpointDetail,
          `failure: ${fetched.failure ?? 'network'}${fetched.detail ? ` (${fetched.detail})` : ''}`,
        ],
      },
      cfg.apiKey,
    );
  }

  const safeEndpoint = fetched.endpoint
    ? formatSafeUrl(fetched.endpoint, cfg.apiKey)
    : formatSafeUrl(candidates[0], cfg.apiKey);

  if (fetched.ids.includes(cfg.model)) {
    return sanitizeCheckResult(
      {
        id: 'model',
        label,
        status: 'pass',
        summary: `模型端点连通正常，已确认模型 "${cfg.model}" 可用（共 ${fetched.ids.length} 个在线模型）`,
        details: [...metaDetails, `endpoint: ${safeEndpoint}`],
      },
      cfg.apiKey,
    );
  }

  const preview = fetched.ids.slice(0, 6).join(', ');
  const suffix = fetched.ids.length > 6 ? ` 等共 ${fetched.ids.length} 个` : '';
  return sanitizeCheckResult(
    {
      id: 'model',
      label,
      status: 'warn',
      summary: `远端模型端点可达，但在线列表中未找到当前配置的模型 "${cfg.model}"`,
      details: [...metaDetails, `endpoint: ${safeEndpoint}`, `远端可用模型: ${preview}${suffix}`],
    },
    cfg.apiKey,
  );
}

function checkSandbox(
  workspaceRoot: string,
  detectSandboxFn: typeof detectSandbox = detectSandbox,
): DoctorCheckResult {
  const label = '命令沙箱后端';
  const detection = detectSandboxFn([workspaceRoot]);
  const kind = detection.sandbox.kind;
  const warnings = detection.warnings ?? [];

  if (kind === 'bwrap' && warnings.length === 0) {
    return {
      id: 'sandbox',
      label,
      status: 'pass',
      summary: 'OS 级命名空间隔离沙箱（bwrap）已启用',
      details: [`backend: ${kind}`, `platform: ${process.platform}`],
    };
  }

  return {
    id: 'sandbox',
    label,
    status: 'warn',
    summary: `已降级为 ${kind} 应用层加固后端（platform: ${process.platform}）`,
    details: [`backend: ${kind}`, `platform: ${process.platform}`, ...warnings],
  };
}

function defaultGitExec(args: string[], cwd: string): GitExecResult {
  const effectiveCwd =
    args[0] === '--version' && (!cwd || !fs.existsSync(cwd)) ? process.cwd() : cwd;
  const r = cp.spawnSync('git', args, {
    cwd: effectiveCwd,
    shell: false,
    windowsHide: true,
    encoding: 'utf8',
    timeout: GIT_EXEC_TIMEOUT_MS,
  });
  if (r.error) {
    return {
      status: r.status ?? null,
      stdout: typeof r.stdout === 'string' ? r.stdout : '',
      stderr:
        (typeof r.stderr === 'string' && r.stderr.trim()) || r.error.message || String(r.error),
    };
  }
  return {
    status: r.status ?? null,
    stdout: typeof r.stdout === 'string' ? r.stdout : '',
    stderr: typeof r.stderr === 'string' ? r.stderr : '',
  };
}

function isUnarchivedWorktreeStatus(status: WorktreeStatus): boolean {
  return status === 'active' || status === 'conflict' || status === 'orphaned';
}

function inspectWorktreeRegistry(
  workspaceRoot: string,
):
  | { ok: true; exists: boolean; activeCount: number; totalCount: number }
  | { ok: false; reason: string } {
  const relPath = path.join('.codehelm', 'worktrees', 'registry.json');
  const candidate = path.join(workspaceRoot, relPath);
  if (!fs.existsSync(candidate)) {
    return { ok: true, exists: false, activeCount: 0, totalCount: 0 };
  }

  let resolved: string;
  try {
    resolved = assertPathInside(workspaceRoot, candidate);
  } catch (e) {
    return {
      ok: false,
      reason: `.codehelm/worktrees/registry.json 路径安全校验失败：${e instanceof Error ? e.message : String(e)}`,
    };
  }

  let read: ReturnType<typeof readTextCapped>;
  try {
    read = readTextCapped(resolved, MAX_REGISTRY_FILE_BYTES);
  } catch (e) {
    return {
      ok: false,
      reason: `读取 .codehelm/worktrees/registry.json 失败：${e instanceof Error ? e.message : String(e)}`,
    };
  }

  if (read.truncated) {
    return {
      ok: false,
      reason: `.codehelm/worktrees/registry.json 超过 ${MAX_REGISTRY_FILE_BYTES} 字节上限`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(read.content);
  } catch (e) {
    return {
      ok: false,
      reason: `.codehelm/worktrees/registry.json JSON 语法损坏：${e instanceof Error ? e.message : String(e)}`,
    };
  }

  if (!isPlainObject(parsed) || parsed.version !== 1 || !isPlainObject(parsed.entries)) {
    return {
      ok: false,
      reason: '.codehelm/worktrees/registry.json 结构非法（期望 { version: 1, entries: { ... } }）',
    };
  }

  let activeCount = 0;
  let totalCount = 0;
  for (const [key, rawEntry] of Object.entries(parsed.entries)) {
    if (!isPlainObject(rawEntry)) {
      return {
        ok: false,
        reason: `.codehelm/worktrees/registry.json 条目 "${key}" 结构非法（非对象）`,
      };
    }
    const status = rawEntry.status;
    if (typeof status !== 'string' || !VALID_WORKTREE_STATUSES.has(status as WorktreeStatus)) {
      return {
        ok: false,
        reason: `.codehelm/worktrees/registry.json 条目 "${key}" 的 status 非法`,
      };
    }
    if (typeof rawEntry.path !== 'string' || !rawEntry.path.trim()) {
      return {
        ok: false,
        reason: `.codehelm/worktrees/registry.json 条目 "${key}" 缺少有效 path 字段`,
      };
    }
    if (typeof rawEntry.branch !== 'string' || !rawEntry.branch.trim()) {
      return {
        ok: false,
        reason: `.codehelm/worktrees/registry.json 条目 "${key}" 缺少有效 branch 字段`,
      };
    }
    if (
      rawEntry.sessionId !== undefined &&
      (typeof rawEntry.sessionId !== 'string' || !rawEntry.sessionId.trim())
    ) {
      return {
        ok: false,
        reason: `.codehelm/worktrees/registry.json 条目 "${key}" 的 sessionId 非法`,
      };
    }

    totalCount += 1;
    if (isUnarchivedWorktreeStatus(status as WorktreeStatus)) {
      activeCount += 1;
    }
  }

  return { ok: true, exists: true, activeCount, totalCount };
}

function checkWorktree(
  workspaceRoot: string,
  gitExec: (args: string[], cwd: string) => GitExecResult = defaultGitExec,
): DoctorCheckResult {
  const label = 'Git Worktree 会话隔离';
  const ver = gitExec(['--version'], workspaceRoot);
  if (ver.status !== 0) {
    return {
      id: 'worktree',
      label,
      status: 'fail',
      summary: '未检测到可用的 Git 命令行工具（git --version 失败）',
      details: [ver.stderr.trim() || '请安装 Git 并确认已加入系统 PATH'].filter(Boolean),
    };
  }
  const gitVersion = ver.stdout.trim().split(/\r?\n/)[0] || 'git available';

  const inside = gitExec(['rev-parse', '--is-inside-work-tree'], workspaceRoot);
  if (inside.status !== 0 || inside.stdout.trim() !== 'true') {
    return {
      id: 'worktree',
      label,
      status: 'warn',
      summary: '当前目录不是 Git 仓库，Git Worktree 会话隔离不可用',
      details: [gitVersion, inside.stderr.trim()].filter(Boolean),
    };
  }

  const wtList = gitExec(['worktree', 'list', '--porcelain'], workspaceRoot);
  if (wtList.status !== 0) {
    return {
      id: 'worktree',
      label,
      status: 'fail',
      summary: '执行 git worktree list --porcelain 失败',
      details: [gitVersion, wtList.stderr.trim() || `exit=${String(wtList.status)}`].filter(
        Boolean,
      ),
    };
  }

  const gitWorktreeCount = wtList.stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith('worktree ')).length;

  const registryCheck = inspectWorktreeRegistry(workspaceRoot);
  if (!registryCheck.ok) {
    return {
      id: 'worktree',
      label,
      status: 'fail',
      summary: 'Worktree 注册表（.codehelm/worktrees/registry.json）校验失败',
      details: [gitVersion, registryCheck.reason],
    };
  }

  const details = [
    gitVersion,
    `git worktree list: ${gitWorktreeCount} 个工作树`,
    registryCheck.exists
      ? `registry.json: 活跃 ${registryCheck.activeCount}/${MAX_ACTIVE_WORKTREES}（总记录 ${registryCheck.totalCount}）`
      : `registry.json: 尚未创建（活跃 0/${MAX_ACTIVE_WORKTREES}）`,
  ];

  if (registryCheck.activeCount >= MAX_ACTIVE_WORKTREES) {
    return {
      id: 'worktree',
      label,
      status: 'warn',
      summary: `活跃隔离 Worktree 数量已达上限（${registryCheck.activeCount}/${MAX_ACTIVE_WORKTREES}），请及时合并或清理闲置工作树`,
      details,
    };
  }

  return {
    id: 'worktree',
    label,
    status: 'pass',
    summary: `Git Worktree 隔离环境就绪（活跃 ${registryCheck.activeCount}/${MAX_ACTIVE_WORKTREES}）`,
    details,
  };
}

function checkHarness(workspaceRoot: string): DoctorCheckResult {
  const label = 'Harness 工程配置（.codehelm/harness.json）';
  const candidate = path.join(workspaceRoot, HARNESS_CONFIG_REL_PATH);

  if (!fs.existsSync(candidate)) {
    const detected = detectVerifyCommands(workspaceRoot);
    if (detected.length > 0) {
      return {
        id: 'harness',
        label,
        status: 'pass',
        summary: `未配置 .codehelm/harness.json，已自动探测到 ${detected.length} 条工程校验命令`,
        details: detected.map((d) => `verify[${d.name}]: ${d.command} (${d.source})`),
      };
    }
    return {
      id: 'harness',
      label,
      status: 'pass',
      summary: '未配置 .codehelm/harness.json（使用默认安全配置，未探测到预设校验脚本）',
      details: [
        '可按需创建 .codehelm/harness.json 显式配置 verify、protectedPaths 与 contextFiles',
      ],
    };
  }

  const loaded = loadHarnessConfig(workspaceRoot);
  const reasons: string[] = [...loaded.warnings];

  for (const [name, cmd] of Object.entries(loaded.config.verify ?? {})) {
    const decision = evaluateCommandPolicy(cmd, {});
    if (!decision.allowed) {
      reasons.push(
        `verify["${name}"] 未通过命令安全策略校验（${cmd}）：${decision.reason ?? '策略拒绝'}`,
      );
    }
  }

  if (reasons.length > 0) {
    return {
      id: 'harness',
      label,
      status: 'fail',
      summary: `.codehelm/harness.json 校验未通过（共 ${reasons.length} 项问题）`,
      details: reasons,
    };
  }

  const verifyEntries = Object.entries(loaded.config.verify ?? {});
  const verifyCount = verifyEntries.length;
  const protectedCount = loaded.config.protectedPaths?.length ?? 0;
  const contextCount = loaded.config.contextFiles?.length ?? 0;

  const details: string[] = [
    `verify: ${verifyCount} 条`,
    `protectedPaths: ${protectedCount} 条`,
    `contextFiles: ${contextCount} 个`,
  ];
  for (const [name, cmd] of verifyEntries) {
    details.push(`verify[${name}]: ${cmd}`);
  }

  return {
    id: 'harness',
    label,
    status: 'pass',
    summary: `.codehelm/harness.json 合法（verify: ${verifyCount}, protectedPaths: ${protectedCount}, contextFiles: ${contextCount}）`,
    details,
  };
}

function readDeclaredHooksTotal(workspaceRoot: string, fallbackCount: number): number {
  try {
    const resolved = assertPathInside(
      workspaceRoot,
      path.join(workspaceRoot, DECLARATIVE_HOOKS_REL_PATH),
    );
    const read = readTextCapped(resolved, MAX_HOOKS_RAW_BYTES);
    if (read.truncated) return fallbackCount;
    const parsed = JSON.parse(read.content) as unknown;
    if (isPlainObject(parsed) && Array.isArray(parsed.hooks)) {
      return parsed.hooks.length;
    }
  } catch {
    // 交由 loadDeclarativeHooks 处理告警
  }
  return fallbackCount;
}

function checkHooks(workspaceRoot: string): DoctorCheckResult {
  const label = '声明式生命周期钩子（.codehelm/hooks.json）';
  const candidate = path.join(workspaceRoot, DECLARATIVE_HOOKS_REL_PATH);

  if (!fs.existsSync(candidate)) {
    return {
      id: 'hooks',
      label,
      status: 'pass',
      summary: '未配置 .codehelm/hooks.json（声明式外部钩子未启用）',
      details: [
        '可按需创建 .codehelm/hooks.json 配置安全只读的 beforeTool / afterTool / onSessionEnd 钩子',
      ],
    };
  }

  const loaded = loadDeclarativeHooks(workspaceRoot);
  if (loaded.warnings.length > 0) {
    return {
      id: 'hooks',
      label,
      status: 'fail',
      summary: `.codehelm/hooks.json 校验未通过（共 ${loaded.warnings.length} 项安全或语法告警）`,
      details: [...loaded.warnings],
    };
  }

  const enabledCount = loaded.hooks.length;
  const totalCount = Math.max(enabledCount, readDeclaredHooksTotal(workspaceRoot, enabledCount));
  const details: string[] = [`已启用钩子: ${enabledCount} / 总钩子数: ${totalCount}`];
  for (const h of loaded.hooks) {
    details.push(`${h.name} [${h.event}] -> ${h.command}`);
  }

  return {
    id: 'hooks',
    label,
    status: 'pass',
    summary: `.codehelm/hooks.json 合法（已启用 ${enabledCount}/${totalCount} 条钩子）`,
    details,
  };
}

/**
 * 执行五维体检并返回结构化报告。
 */
export async function runDoctorChecks(opts: RunDoctorChecksOptions): Promise<DoctorReport> {
  const workspaceRoot = path.resolve(opts.workspaceRoot);
  const mergedFlags: CliModelFlagOverrides = {
    ...opts.modelFlags,
    ...(opts.apiKey !== undefined ? { apiKey: opts.apiKey } : {}),
    ...(opts.baseURL !== undefined ? { baseURL: opts.baseURL } : {}),
    ...(opts.provider !== undefined ? { provider: opts.provider } : {}),
    ...(opts.model !== undefined ? { model: opts.model } : {}),
    ...(opts.preset !== undefined ? { preset: opts.preset } : {}),
  };

  const cfg = resolveCliModelConfig(mergedFlags, {
    env: opts.env,
    userConfigPath: opts.userConfigPath,
  });

  const modelResult = await checkModel(cfg, Boolean(opts.offline), opts.deps?.fetchImpl);
  const sandboxResult = checkSandbox(workspaceRoot, opts.deps?.detectSandboxFn ?? detectSandbox);
  const worktreeResult = checkWorktree(workspaceRoot, opts.deps?.gitExec ?? defaultGitExec);
  const harnessResult = checkHarness(workspaceRoot);
  const hooksResult = checkHooks(workspaceRoot);

  const checks: DoctorCheckResult[] = [
    modelResult,
    sandboxResult,
    worktreeResult,
    harnessResult,
    hooksResult,
  ];

  const summary: DoctorSummaryCounts = { pass: 0, warn: 0, fail: 0 };
  for (const item of checks) {
    summary[item.status] += 1;
  }

  return {
    ok: summary.fail === 0,
    workspaceRoot,
    summary,
    checks,
  };
}

/** 格式化默认终端模式体检输出。 */
export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [`CodeHelm 环境体检（工作区：${report.workspaceRoot}）`, ''];

  for (const check of report.checks) {
    const tag = `[${check.status.toUpperCase()}]`;
    lines.push(`${tag} ${check.label} (${check.id}) — ${check.summary}`);
    for (const detail of check.details) {
      lines.push(`  - ${detail}`);
    }
  }

  lines.push(
    '',
    `体检完成：${report.summary.pass} 通过，${report.summary.warn} 警告，${report.summary.fail} 失败`,
  );

  return lines.join('\n') + '\n';
}

/**
 * 执行 `codehelm doctor` 子命令并返回进程退出码（0 / 1 / 2）。
 */
export async function executeDoctorCommand(
  argv: string[],
  io: CliIO = createDefaultCliIO(),
  deps?: DoctorCommandDeps,
): Promise<number> {
  const parsed = parseDoctorArgs(argv);
  if (!parsed.ok) {
    if (parsed.json) {
      io.stdout.write(JSON.stringify({ ok: false, error: parsed.error }) + '\n');
    } else {
      io.stderr.write(`错误：${parsed.error}\n使用 "codehelm doctor --help" 查看用法。\n`);
    }
    return 2;
  }

  if (parsed.args.help) {
    io.stdout.write(DOCTOR_HELP_TEXT);
    return 0;
  }

  const workspaceRoot = parsed.args.workspace
    ? path.resolve(io.cwd, parsed.args.workspace)
    : path.resolve(io.cwd);

  const report = await runDoctorChecks({
    workspaceRoot,
    offline: parsed.args.offline,
    apiKey: parsed.args.apiKey,
    baseURL: parsed.args.baseURL,
    provider: parsed.args.provider,
    model: parsed.args.model,
    preset: parsed.args.preset,
    env: io.env,
    userConfigPath: io.userConfigPath,
    deps,
  });

  if (parsed.args.json) {
    io.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    io.stdout.write(formatDoctorReport(report));
  }

  return report.summary.fail > 0 ? 1 : 0;
}

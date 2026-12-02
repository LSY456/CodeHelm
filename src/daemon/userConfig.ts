/**
 * 独立用户级配置与凭据持久化层（Web Harness / Daemon 共用）。
 *
 * 存放在 `~/.codehelm/`（与工作区 `.codehelm/` 隔离）：
 * - `config.json`：模型配置与 API Key（仅属主可读，POSIX 0700/0600，Windows 通过 icacls 收紧 DACL）
 * - `workspaces.json`：最近打开的工作区列表（最多保留 12 条，按最近使用倒序）
 *
 * 全部写入走同目录 `.tmp` + `rename` 原子落盘，避免进程中断留下半截 JSON。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ensureCodeHelmDir, hardenCodeHelmDirAcl } from '../../shared/codehelmDir';

export type UserConfigProvider = 'auto' | 'openai' | 'anthropic';
export type UserConfigTheme = 'dark' | 'light' | 'system';

export interface UserWebConfig {
  apiKey?: string;
  model?: string;
  baseURL?: string;
  provider?: UserConfigProvider;
  preset?: string;
  maxToolRounds?: number;
  maxContextTokens?: number;
  temperature?: number;
  theme?: UserConfigTheme;
}

export type PublicUserConfig = Omit<UserWebConfig, 'apiKey'> & { hasApiKey: boolean };

export interface RecentWorkspace {
  path: string;
  name: string;
  lastUsedAt: number;
}

export const MAX_RECENT_WORKSPACES = 12;

const VALID_PROVIDERS: ReadonlySet<string> = new Set<UserConfigProvider>([
  'auto',
  'openai',
  'anthropic',
]);

const VALID_THEMES: ReadonlySet<string> = new Set<UserConfigTheme>(['dark', 'light', 'system']);

const MIN_TOOL_ROUNDS = 1;
const MAX_TOOL_ROUNDS = 50;
const MIN_TEMPERATURE = 0;
const MAX_TEMPERATURE = 2;
const MIN_CONTEXT_TOKENS = 1;
const MAX_CONTEXT_TOKENS = 2_000_000;

/** 默认用户级 `.codehelm` 目录：`~/.codehelm` */
export function defaultUserCodeHelmDir(): string {
  return path.join(os.homedir(), '.codehelm');
}

/** 默认用户级配置文件路径：`~/.codehelm/config.json` */
export function defaultUserConfigPath(): string {
  return path.join(defaultUserCodeHelmDir(), 'config.json');
}

/** 默认最近工作区列表路径：`~/.codehelm/workspaces.json` */
export function defaultWorkspacesPath(): string {
  return path.join(defaultUserCodeHelmDir(), 'workspaces.json');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseProvider(value: unknown): UserConfigProvider | undefined {
  if (typeof value === 'string' && VALID_PROVIDERS.has(value)) {
    return value as UserConfigProvider;
  }
  return undefined;
}

function parseTheme(value: unknown): UserConfigTheme | undefined {
  if (typeof value === 'string' && VALID_THEMES.has(value)) {
    return value as UserConfigTheme;
  }
  return undefined;
}

function parseMaxToolRounds(value: unknown): number | undefined {
  if (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= MIN_TOOL_ROUNDS &&
    value <= MAX_TOOL_ROUNDS
  ) {
    return Math.round(value);
  }
  return undefined;
}

function parseMaxContextTokens(value: unknown): number | undefined {
  if (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= MIN_CONTEXT_TOKENS &&
    value <= MAX_CONTEXT_TOKENS
  ) {
    return Math.round(value);
  }
  return undefined;
}

function parseTemperature(value: unknown): number | undefined {
  if (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= MIN_TEMPERATURE &&
    value <= MAX_TEMPERATURE
  ) {
    return value;
  }
  return undefined;
}

function sanitizeUserConfig(raw: unknown): UserWebConfig {
  if (!isPlainObject(raw)) return {};

  const cfg: UserWebConfig = {};

  const apiKey = parseNonEmptyString(raw.apiKey);
  if (apiKey !== undefined) cfg.apiKey = apiKey;

  const model = parseNonEmptyString(raw.model);
  if (model !== undefined) cfg.model = model;

  const baseURL = parseNonEmptyString(raw.baseURL);
  if (baseURL !== undefined) cfg.baseURL = baseURL;

  const provider = parseProvider(raw.provider);
  if (provider !== undefined) cfg.provider = provider;

  const preset = parseNonEmptyString(raw.preset);
  if (preset !== undefined) cfg.preset = preset;

  const maxToolRounds = parseMaxToolRounds(raw.maxToolRounds);
  if (maxToolRounds !== undefined) cfg.maxToolRounds = maxToolRounds;

  const maxContextTokens = parseMaxContextTokens(raw.maxContextTokens);
  if (maxContextTokens !== undefined) cfg.maxContextTokens = maxContextTokens;

  const temperature = parseTemperature(raw.temperature);
  if (temperature !== undefined) cfg.temperature = temperature;

  const theme = parseTheme(raw.theme);
  if (theme !== undefined) cfg.theme = theme;

  return cfg;
}

/**
 * 原子写入 JSON 文件：
 * - 确保目录存在并收紧权限（POSIX 0700 / 文件 0600，Windows 调 `hardenCodeHelmDirAcl`）
 * - 先写同目录 `.tmp`，再 `renameSync` 覆盖目标文件
 */
function writeJsonAtomic(targetPath: string, data: unknown): void {
  const dir = path.dirname(targetPath);
  ensureCodeHelmDir(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  if (process.platform === 'win32') {
    hardenCodeHelmDirAcl(dir);
  } else {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      /* 权限加固失败不阻断写入 */
    }
  }

  const nonce = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  const tmpPath = path.join(dir, `.${path.basename(targetPath)}.${nonce}.tmp`);
  const payload = JSON.stringify(data, null, 2) + '\n';

  try {
    fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(tmpPath, 0o600);
      } catch {
        /* 忽略 */
      }
    }
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      /* 忽略临时文件清理错误 */
    }
    throw err;
  }
}

/**
 * 读取用户级配置。文件不存在、不可读或 JSON 损坏时安全返回 `{}`，不抛错。
 */
export function loadUserConfig(configPath: string = defaultUserConfigPath()): UserWebConfig {
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }

  return sanitizeUserConfig(parsed);
}

/**
 * 合并并原子保存用户级配置：
 * - 若 `patch.apiKey` 为 `undefined` 或空串 `''`（含纯空白）且 `clearApiKey !== true`，保留已有 `apiKey` 不覆盖；
 * - 显式 `clearApiKey: true` 时删除 `apiKey`；
 * - 返回合并后的最新 `UserWebConfig`。
 */
export function saveUserConfig(
  patch: Partial<UserWebConfig> & { clearApiKey?: boolean },
  configPath: string = defaultUserConfigPath(),
): UserWebConfig {
  const current = loadUserConfig(configPath);
  const next: UserWebConfig = { ...current };

  if (patch.clearApiKey === true) {
    delete next.apiKey;
  } else if (typeof patch.apiKey === 'string') {
    const trimmedKey = patch.apiKey.trim();
    if (trimmedKey.length > 0) {
      next.apiKey = trimmedKey;
    }
    // 空串 / 纯空白且 clearApiKey !== true：保留已有 apiKey
  }

  if (patch.model !== undefined) {
    const model = parseNonEmptyString(patch.model);
    if (model !== undefined) {
      next.model = model;
    } else if (typeof patch.model === 'string') {
      delete next.model;
    }
  }

  if (patch.baseURL !== undefined) {
    const baseURL = parseNonEmptyString(patch.baseURL);
    if (baseURL !== undefined) {
      next.baseURL = baseURL;
    } else if (typeof patch.baseURL === 'string') {
      delete next.baseURL;
    }
  }

  if (patch.preset !== undefined) {
    const preset = parseNonEmptyString(patch.preset);
    if (preset !== undefined) {
      next.preset = preset;
    } else if (typeof patch.preset === 'string') {
      delete next.preset;
    }
  }

  if (patch.provider !== undefined) {
    const provider = parseProvider(patch.provider);
    if (provider !== undefined) {
      next.provider = provider;
    }
  }

  if (patch.theme !== undefined) {
    const theme = parseTheme(patch.theme);
    if (theme !== undefined) {
      next.theme = theme;
    }
  }

  if (patch.maxToolRounds !== undefined) {
    const maxToolRounds = parseMaxToolRounds(patch.maxToolRounds);
    if (maxToolRounds !== undefined) {
      next.maxToolRounds = maxToolRounds;
    }
  }

  if (patch.maxContextTokens !== undefined) {
    const maxContextTokens = parseMaxContextTokens(patch.maxContextTokens);
    if (maxContextTokens !== undefined) {
      next.maxContextTokens = maxContextTokens;
    }
  }

  if (patch.temperature !== undefined) {
    const temperature = parseTemperature(patch.temperature);
    if (temperature !== undefined) {
      next.temperature = temperature;
    }
  }

  writeJsonAtomic(configPath, next);
  return { ...next };
}

/**
 * 构造脱敏公开视图：绝不包含 `apiKey` 明文，只暴露 `hasApiKey`。
 */
export function toPublicConfig(cfg: UserWebConfig): PublicUserConfig {
  const { apiKey, ...rest } = cfg;
  return {
    ...rest,
    hasApiKey: Boolean(apiKey && apiKey.trim()),
  };
}

function workspaceDedupKey(workspacePath: string): string {
  const resolved = path.resolve(workspacePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function workspaceDisplayName(resolvedPath: string): string {
  return path.basename(resolvedPath) || resolvedPath;
}

function normalizeRecentWorkspaces(items: unknown[]): RecentWorkspace[] {
  const byKey = new Map<string, RecentWorkspace>();

  for (const raw of items) {
    if (!isPlainObject(raw)) continue;
    const rawPath = parseNonEmptyString(raw.path);
    if (!rawPath) continue;
    if (typeof raw.lastUsedAt !== 'number' || !Number.isFinite(raw.lastUsedAt)) continue;

    const resolved = path.resolve(rawPath);
    const key = workspaceDedupKey(resolved);
    const name = parseNonEmptyString(raw.name) ?? workspaceDisplayName(resolved);
    const existing = byKey.get(key);
    if (!existing || raw.lastUsedAt > existing.lastUsedAt) {
      byKey.set(key, { path: resolved, name, lastUsedAt: raw.lastUsedAt });
    }
  }

  return [...byKey.values()]
    .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
    .slice(0, MAX_RECENT_WORKSPACES);
}

/**
 * 读取最近工作区列表；文件不存在或 JSON 损坏时安全返回 `[]`。
 */
export function loadRecentWorkspaces(
  filePath: string = defaultWorkspacesPath(),
): RecentWorkspace[] {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }

  if (Array.isArray(parsed)) {
    return normalizeRecentWorkspaces(parsed);
  }
  if (isPlainObject(parsed) && Array.isArray(parsed.workspaces)) {
    return normalizeRecentWorkspaces(parsed.workspaces);
  }
  return [];
}

/**
 * 记录一次工作区访问：
 * - 去重（Windows 下大小写不敏感）
 * - 按 `lastUsedAt` 倒序保留最多 12 条
 * - 原子写落盘并返回最新列表
 */
export function recordRecentWorkspace(
  workspacePath: string,
  filePath: string = defaultWorkspacesPath(),
  now: () => number = Date.now,
): RecentWorkspace[] {
  const trimmed = workspacePath.trim();
  const existing = loadRecentWorkspaces(filePath);
  if (!trimmed) {
    return existing;
  }

  const resolved = path.resolve(trimmed);
  const key = workspaceDedupKey(resolved);
  const entry: RecentWorkspace = {
    path: resolved,
    name: workspaceDisplayName(resolved),
    lastUsedAt: now(),
  };

  const filtered = existing.filter((item) => workspaceDedupKey(item.path) !== key);
  const next = [entry, ...filtered]
    .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
    .slice(0, MAX_RECENT_WORKSPACES);

  writeJsonAtomic(filePath, next);
  return next;
}

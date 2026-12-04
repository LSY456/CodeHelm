/**
 * 工作区级 Harness 配置加载、受保护路径匹配与上下文文件安全注入（Spec 006）。
 *
 * 配置文件位于 `<workspaceRoot>/.codehelm/harness.json`：
 *  - 文件不存在时静默返回空配置 `{}`，不产生告警，不影响既有工作区行为；
 *  - JSON 损坏、类型不符或越界字段一律安全降级，并通过 `warnings` 显式披露；
 *  - 所有磁盘读取均经过 `assertPathInside` + `readTextCapped`，防御符号链接逃逸与超大文件 OOM。
 */
import * as fs from 'fs';
import * as path from 'path';
import { assertPathInside } from './paths';
import { readTextCapped } from './tools';

export type CompactionMode = 'auto' | 'deterministic' | 'off';

export interface HarnessConfig {
  verify?: Record<string, string>;
  protectedPaths?: string[];
  contextFiles?: string[];
  maxToolRounds?: number;
  maxSessionTokens?: number;
  compactionMode?: CompactionMode;
}

export interface HarnessConfigLoadResult {
  config: HarnessConfig;
  source?: string;
  warnings: string[];
}

export const HARNESS_CONFIG_REL_PATH = path.join('.codehelm', 'harness.json');
export const MAX_VERIFY_COMMANDS = 12;
export const MAX_PROTECTED_PATHS = 32;
export const MAX_CONTEXT_FILES = 10;
export const MIN_TOOL_ROUNDS = 1;
export const MAX_TOOL_ROUNDS = 50;
export const MIN_SESSION_TOKENS = 0;
export const MAX_SESSION_TOKENS = 2_000_000;
export const DEFAULT_CONTEXT_MAX_CHARS = 8_000;

/** harness.json 单文件读盘上限（字节）。 */
const MAX_HARNESS_CONFIG_BYTES = 64 * 1024;

/** 单个 contextFile 读盘上限（字节，覆盖中文 UTF-8 与截取预算）。 */
const MAX_CONTEXT_FILE_BYTES = 64 * 1024;

const VALID_COMPACTION_MODES = new Set<CompactionMode>(['auto', 'deterministic', 'off']);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 校验工作区相对路径字符串：拒绝空值、NUL、绝对路径与 `..` 越界段。 */
function validateRelativeContextPath(
  raw: unknown,
): { ok: true; rel: string } | { ok: false; reason: string } {
  if (typeof raw !== 'string') {
    return { ok: false, reason: '非字符串项' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, reason: '空路径' };
  }
  if (trimmed.includes('\0')) {
    return { ok: false, reason: '包含非法 NUL 字符' };
  }
  if (
    path.isAbsolute(trimmed) ||
    /^[a-zA-Z]:/.test(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\')
  ) {
    return { ok: false, reason: '仅允许工作区相对路径' };
  }
  const normalized = trimmed.replace(/\\/g, '/');
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '..')) {
    return { ok: false, reason: '包含越界路径段 ".."' };
  }
  return { ok: true, rel: normalized.replace(/^\.\/+/, '') };
}

/**
 * 读取并校验 `<workspaceRoot>/.codehelm/harness.json`。
 * 文件不存在时静默返回 `{ config: {}, warnings: [] }`；JSON 损坏或字段非法时安全降级并记录告警。
 */
export function loadHarnessConfig(workspaceRoot: string): HarnessConfigLoadResult {
  if (!workspaceRoot) {
    return { config: {}, warnings: [] };
  }

  const candidate = path.join(workspaceRoot, HARNESS_CONFIG_REL_PATH);
  if (!fs.existsSync(candidate)) {
    return { config: {}, warnings: [] };
  }

  const source = HARNESS_CONFIG_REL_PATH.replace(/\\/g, '/');
  const warnings: string[] = [];

  let resolved: string;
  try {
    resolved = assertPathInside(workspaceRoot, candidate);
  } catch (e) {
    warnings.push(
      `已忽略 ${source}：路径校验失败（${e instanceof Error ? e.message : String(e)}）`,
    );
    return { config: {}, source, warnings };
  }

  let read: ReturnType<typeof readTextCapped>;
  try {
    read = readTextCapped(resolved, MAX_HARNESS_CONFIG_BYTES);
  } catch (e) {
    warnings.push(`已忽略 ${source}：读取失败（${e instanceof Error ? e.message : String(e)}）`);
    return { config: {}, source, warnings };
  }

  if (read.truncated) {
    warnings.push(`已忽略 ${source}：文件超过 ${MAX_HARNESS_CONFIG_BYTES} 字节上限`);
    return { config: {}, source, warnings };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(read.content);
  } catch (e) {
    warnings.push(
      `解析 ${source} 失败（已降级为空配置）：${e instanceof Error ? e.message : String(e)}`,
    );
    return { config: {}, source, warnings };
  }

  if (!isPlainObject(parsed)) {
    warnings.push(`已忽略 ${source}：顶层内容必须为 JSON 对象`);
    return { config: {}, source, warnings };
  }

  const config: HarnessConfig = {};

  // 1. verify: Record<string, string>，最多 12 条且均为非空字符串
  if (parsed.verify !== undefined) {
    if (!isPlainObject(parsed.verify)) {
      warnings.push('verify 字段必须为对象（命令名 -> 命令字符串），已忽略');
    } else {
      const verify: Record<string, string> = {};
      let count = 0;
      let overflowed = false;
      for (const [rawKey, rawVal] of Object.entries(parsed.verify)) {
        const key = rawKey.trim();
        if (!key) {
          warnings.push('verify 中存在空命令名，已跳过');
          continue;
        }
        if (typeof rawVal !== 'string' || !rawVal.trim()) {
          warnings.push(`verify["${key}"] 必须为非空字符串，已跳过`);
          continue;
        }
        if (count >= MAX_VERIFY_COMMANDS) {
          overflowed = true;
          continue;
        }
        verify[key] = rawVal.trim();
        count += 1;
      }
      if (overflowed) {
        warnings.push(`verify 最多支持 ${MAX_VERIFY_COMMANDS} 条命令，超出部分已忽略`);
      }
      if (count > 0) {
        config.verify = verify;
      }
    }
  }

  // 2. protectedPaths: string[]，最多 32 条
  if (parsed.protectedPaths !== undefined) {
    if (!Array.isArray(parsed.protectedPaths)) {
      warnings.push('protectedPaths 字段必须为字符串数组，已忽略');
    } else {
      const patterns: string[] = [];
      let overflowed = false;
      for (const item of parsed.protectedPaths) {
        if (typeof item !== 'string' || !item.trim()) {
          warnings.push('protectedPaths 中存在非字符串或空模式，已跳过');
          continue;
        }
        if (patterns.length >= MAX_PROTECTED_PATHS) {
          overflowed = true;
          continue;
        }
        patterns.push(item.trim());
      }
      if (overflowed) {
        warnings.push(`protectedPaths 最多支持 ${MAX_PROTECTED_PATHS} 条规则，超出部分已忽略`);
      }
      if (patterns.length > 0) {
        config.protectedPaths = patterns;
      }
    }
  }

  // 3. contextFiles: string[]，最多 10 条且拒绝 `..` 越界与绝对路径
  if (parsed.contextFiles !== undefined) {
    if (!Array.isArray(parsed.contextFiles)) {
      warnings.push('contextFiles 字段必须为字符串数组，已忽略');
    } else {
      const files: string[] = [];
      let overflowed = false;
      for (const item of parsed.contextFiles) {
        const checked = validateRelativeContextPath(item);
        if (!checked.ok) {
          warnings.push(`contextFiles 项无效（${checked.reason}）：${String(item)}，已跳过`);
          continue;
        }
        if (files.length >= MAX_CONTEXT_FILES) {
          overflowed = true;
          continue;
        }
        files.push(checked.rel);
      }
      if (overflowed) {
        warnings.push(`contextFiles 最多支持 ${MAX_CONTEXT_FILES} 个文件，超出部分已忽略`);
      }
      if (files.length > 0) {
        config.contextFiles = files;
      }
    }
  }

  // 4. maxToolRounds: 1..50
  if (parsed.maxToolRounds !== undefined) {
    if (typeof parsed.maxToolRounds !== 'number' || !Number.isFinite(parsed.maxToolRounds)) {
      warnings.push('maxToolRounds 必须为有限数字，已忽略');
    } else {
      const floored = Math.floor(parsed.maxToolRounds);
      const clamped = Math.min(MAX_TOOL_ROUNDS, Math.max(MIN_TOOL_ROUNDS, floored));
      if (clamped !== parsed.maxToolRounds) {
        warnings.push(
          `maxToolRounds=${parsed.maxToolRounds} 超出范围 [${MIN_TOOL_ROUNDS}, ${MAX_TOOL_ROUNDS}] 或非整数，已钳制为 ${clamped}`,
        );
      }
      config.maxToolRounds = clamped;
    }
  }

  // 5. maxSessionTokens: 0..2_000_000
  if (parsed.maxSessionTokens !== undefined) {
    if (typeof parsed.maxSessionTokens !== 'number' || !Number.isFinite(parsed.maxSessionTokens)) {
      warnings.push('maxSessionTokens 必须为有限数字，已忽略');
    } else {
      const floored = Math.floor(parsed.maxSessionTokens);
      const clamped = Math.min(MAX_SESSION_TOKENS, Math.max(MIN_SESSION_TOKENS, floored));
      if (clamped !== parsed.maxSessionTokens) {
        warnings.push(
          `maxSessionTokens=${parsed.maxSessionTokens} 超出范围 ` +
            `[${MIN_SESSION_TOKENS}, ${MAX_SESSION_TOKENS}] 或非整数，已钳制为 ${clamped}`,
        );
      }
      config.maxSessionTokens = clamped;
    }
  }

  // 6. compactionMode: 'auto' | 'deterministic' | 'off'
  if (parsed.compactionMode !== undefined) {
    if (
      typeof parsed.compactionMode === 'string' &&
      VALID_COMPACTION_MODES.has(parsed.compactionMode as CompactionMode)
    ) {
      config.compactionMode = parsed.compactionMode as CompactionMode;
    } else {
      warnings.push(`compactionMode 无效（期望 'auto' | 'deterministic' | 'off'），已忽略`);
    }
  }

  return { config, source, warnings };
}

/** 归一化为无前导 `./`、`/` 与尾随 `/` 的 POSIX 相对路径。 */
function normalizePosixPath(p: string): string {
  return p
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
}

function escapeRegexChar(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 将单条受保护路径模式编译为正则：
 *  - 双星号加斜杠（globstar dir）匹配零层或多层目录；`**` 匹配跨目录任意字符；
 *  - `*` 匹配单段内任意非 `/` 字符；`?` 匹配单段内任意单个非 `/` 字符；
 *  - 尾随 `/` 或无通配符字面量同时支持目录前缀匹配（如 `secrets/`、`config/prod`）。
 */
function compileProtectedPattern(rawPattern: string): RegExp | null {
  const trimmed = rawPattern
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '');
  if (!trimmed) return null;

  const isDirSuffix = trimmed.endsWith('/');
  const body = isDirSuffix ? trimmed.replace(/\/+$/, '') : trimmed;
  if (!body) return null;

  const hasGlob = body.includes('*') || body.includes('?');
  let regexStr = '';
  let i = 0;
  while (i < body.length) {
    if (body.startsWith('**/', i)) {
      regexStr += '(?:.+/)?';
      i += 3;
    } else if (body.startsWith('**', i)) {
      regexStr += '.*';
      i += 2;
    } else if (body[i] === '*') {
      regexStr += '[^/]*';
      i += 1;
    } else if (body[i] === '?') {
      regexStr += '[^/]';
      i += 1;
    } else {
      regexStr += escapeRegexChar(body[i]);
      i += 1;
    }
  }

  if (isDirSuffix || !hasGlob) {
    return new RegExp(`^${regexStr}(?:/.*)?$`);
  }
  return new RegExp(`^${regexStr}$`);
}

/**
 * 判断工作区相对 POSIX 路径是否命中受保护路径规则。
 * 支持 `*`、`**`、`?` 与目录前缀匹配。
 */
export function isProtectedPath(relPosixPath: string, patterns: string[]): boolean {
  if (!relPosixPath || !Array.isArray(patterns) || patterns.length === 0) {
    return false;
  }
  const normalizedPath = normalizePosixPath(relPosixPath);
  if (!normalizedPath) return false;

  for (const rawPattern of patterns) {
    if (typeof rawPattern !== 'string') continue;
    const re = compileProtectedPattern(rawPattern);
    if (re && re.test(normalizedPath)) {
      return true;
    }
  }
  return false;
}

/**
 * 安全读取 `harness.json` 中声明的 `contextFiles` 并组装为上下文段落。
 * 仅允许读取工作区内的普通文件，默认总上限 8000 字符，超长截断并显式标注。
 * 无可读取内容时返回空字符串 `''`。
 */
export function loadHarnessContextSection(
  workspaceRoot: string,
  contextFiles: string[],
  maxTotalChars: number = DEFAULT_CONTEXT_MAX_CHARS,
): string {
  if (!workspaceRoot || !Array.isArray(contextFiles) || contextFiles.length === 0) {
    return '';
  }
  const cap = Number.isFinite(maxTotalChars)
    ? Math.max(0, Math.floor(maxTotalChars))
    : DEFAULT_CONTEXT_MAX_CHARS;
  if (cap <= 0) return '';

  const blocks: { source: string; body: string }[] = [];
  let remaining = cap;
  let truncated = false;
  const seen = new Set<string>();

  for (const rawRel of contextFiles) {
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    const checked = validateRelativeContextPath(rawRel);
    if (!checked.ok) continue;

    const label = checked.rel;
    if (seen.has(label)) continue;
    seen.add(label);

    const candidate = path.join(workspaceRoot, ...label.split('/'));
    if (!fs.existsSync(candidate)) continue;

    let resolved: string;
    try {
      resolved = assertPathInside(workspaceRoot, candidate);
    } catch {
      continue;
    }

    let read: ReturnType<typeof readTextCapped>;
    try {
      // 按剩余字符预算放大字节上限（UTF-8 最多 4 字节/字符），兼顾中文与内存上限
      const byteCap = Math.min(MAX_CONTEXT_FILE_BYTES, Math.max(4096, remaining * 4));
      read = readTextCapped(resolved, byteCap);
    } catch {
      continue;
    }

    const cleaned = read.content.replace(/\r\n/g, '\n').trim();
    if (!cleaned) continue;

    if (read.truncated) truncated = true;
    if (cleaned.length > remaining) {
      blocks.push({ source: label, body: cleaned.slice(0, remaining).trimEnd() });
      remaining = 0;
      truncated = true;
    } else {
      blocks.push({ source: label, body: cleaned });
      remaining -= cleaned.length;
    }
  }

  if (blocks.length === 0) return '';

  const body = blocks.map((b) => `### ${b.source}\n${b.body}`).join('\n\n');
  const lines = [`## 项目上下文文件（来自 ${blocks.map((b) => b.source).join('、')}）`, '', body];
  if (truncated) {
    lines.push('', `（注：上下文文件内容较长，已按 ${cap} 字符上限截断）`);
  }
  return lines.join('\n');
}

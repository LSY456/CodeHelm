import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import {
  DEFAULT_MAX_TOOL_ROUNDS,
  type Attachment,
  type ServicesListResult,
} from '../../shared/protocol';
import { detectModelPreset } from '../modelPresets';
import { assertPathInside, assertPathInsideAny, canonicalize } from './paths';
import {
  evaluateCommandPolicy,
  executeCommand,
  globFiles,
  isDevModeAutoApprovable,
  readTextCapped,
  type CommandRunner,
} from './tools';
import { loadHarnessConfig } from './harnessConfig';
import { loadDeclarativeHooks } from './declarativeHooks';
import { detectVerifyCommands, formatVerifyDigest, type VerifyCheckResult } from './harnessVerify';
import { detectSandbox } from './sandbox';

const execFileAsync = promisify(execFile);

const MAX_MENTION_FILE_BYTES = 200_000;
const MAX_MENTION_RESULTS = 20;
const MAX_FS_LIST_ENTRIES = 300;
const MAX_FS_READ_BYTES = 200_000;
const MAX_FS_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_GIT_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_GIT_DIFF_CHARS = 200_000;
const FS_IGNORED_NAMES = new Set(['.git', 'node_modules', 'dist', 'out', '.codehelm']);
const IMAGE_EXT_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

export interface WebBridgeConfig {
  apiKey?: string;
  model?: string;
  baseURL?: string;
  provider?: 'auto' | 'openai' | 'anthropic';
  preset?: string;
  maxToolRounds?: number;
  temperature?: number;
  theme?: 'dark' | 'light' | 'system';
}

export interface WebBridgeConfigStore {
  load(): WebBridgeConfig;
  save(patch: Partial<WebBridgeConfig> & { clearApiKey?: boolean }): WebBridgeConfig;
}

export interface WorkspaceDirEntry {
  name: string;
  path: string;
  kind: 'dir' | 'file';
  size?: number;
}

export type WorkspaceListResult =
  { ok: true; dir: string; entries: WorkspaceDirEntry[] } | { ok: false; notice: string };

export interface WorkspaceFilePreview {
  path: string;
  content: string;
  truncated: boolean;
  isImage?: true;
  mimeType?: string;
}

export type WorkspaceFileReadResult =
  { ok: true; payload: WorkspaceFilePreview } | { ok: false; notice: string };

export interface GitStatusResult {
  available: boolean;
  branch: string;
  files: Array<{ status: string; path: string }>;
}

export interface GitDiffPayload {
  path: string;
  diff: string;
  oldContent?: string;
  newContent?: string;
}

export type GitDiffResult = { ok: true; payload: GitDiffPayload } | { ok: false; notice: string };

export interface WorkspaceMentionItem {
  id: string;
  kind: 'file';
  label: string;
  detail: string;
  path: string;
}

export function createMemoryConfigStore(): WebBridgeConfigStore {
  let state: WebBridgeConfig = {};
  return {
    load: () => ({ ...state }),
    save: (patch) => {
      const next: WebBridgeConfig = { ...state };
      if (patch.clearApiKey) {
        delete next.apiKey;
      } else if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) {
        next.apiKey = patch.apiKey.trim();
      }
      if (patch.model !== undefined) next.model = patch.model;
      if (patch.baseURL !== undefined) next.baseURL = patch.baseURL;
      if (patch.provider !== undefined) next.provider = patch.provider;
      if (patch.preset !== undefined) next.preset = patch.preset;
      if (patch.maxToolRounds !== undefined) next.maxToolRounds = patch.maxToolRounds;
      if (patch.temperature !== undefined) next.temperature = patch.temperature;
      if (patch.theme !== undefined) next.theme = patch.theme;
      state = next;
      return { ...state };
    },
  };
}

export function toPublicConfig(cfg: WebBridgeConfig, fallbackModel?: string) {
  const baseURL = cfg.baseURL ?? '';
  const provider = cfg.provider ?? 'auto';
  return {
    baseURL,
    model: cfg.model || fallbackModel || '',
    provider,
    preset: cfg.preset || detectModelPreset(baseURL, provider),
    maxToolRounds: cfg.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS,
    temperature: cfg.temperature ?? null,
    theme: cfg.theme ?? 'system',
  };
}

export function sanitizeSettingsPatch(
  raw: Partial<WebBridgeConfig> & { clearApiKey?: boolean },
): Partial<WebBridgeConfig> & { clearApiKey?: boolean } {
  const out: Partial<WebBridgeConfig> & { clearApiKey?: boolean } = {};
  if (raw.clearApiKey === true) {
    out.clearApiKey = true;
  } else if (typeof raw.apiKey === 'string' && raw.apiKey.trim()) {
    out.apiKey = raw.apiKey.trim();
  }
  if (typeof raw.model === 'string') out.model = raw.model.trim();
  if (typeof raw.baseURL === 'string') out.baseURL = raw.baseURL.trim();
  if (raw.provider === 'auto' || raw.provider === 'openai' || raw.provider === 'anthropic') {
    out.provider = raw.provider;
  }
  if (typeof raw.preset === 'string') out.preset = raw.preset.trim();
  if (typeof raw.maxToolRounds === 'number' && Number.isFinite(raw.maxToolRounds)) {
    out.maxToolRounds = raw.maxToolRounds;
  }
  if (typeof raw.temperature === 'number' && Number.isFinite(raw.temperature)) {
    out.temperature = raw.temperature;
  }
  if (raw.theme === 'dark' || raw.theme === 'light' || raw.theme === 'system') {
    out.theme = raw.theme;
  }
  return out;
}

export function resolveSafeWorkspacePath(
  activeWorkspaceRoot: string,
  roots: readonly string[],
  targetPath: string,
): { root: string; resolved: string } {
  if (path.isAbsolute(targetPath) && roots.length > 1) {
    return assertPathInsideAny(roots, targetPath);
  }
  const resolved = assertPathInside(activeWorkspaceRoot, targetPath);
  return { root: canonicalize(activeWorkspaceRoot), resolved };
}

export function toRelPosix(rootPath: string, absPath: string): string {
  const rel = path.relative(rootPath, absPath).replace(/\\/g, '/');
  return rel === '.' ? '' : rel;
}

export function validateWorkspaceDirectory(
  rawPath: string,
): { ok: true; resolved: string } | { ok: false; notice: string } {
  if (!rawPath) {
    return { ok: false, notice: '请输入有效的工作区文件夹路径' };
  }
  const candidate = path.resolve(rawPath);
  try {
    const st = fs.statSync(candidate);
    if (!st.isDirectory()) {
      return { ok: false, notice: `目标路径不是文件夹：${rawPath}` };
    }
  } catch {
    return { ok: false, notice: `工作区路径不存在或无法访问：${rawPath}` };
  }
  return { ok: true, resolved: canonicalize(candidate) };
}

export function applyLocalWorkspaceSelection(
  roots: string[],
  recentWorkspaces: Array<{ path: string; name: string; lastUsedAt: number }>,
  resolved: string,
): Array<{ path: string; name: string; lastUsedAt: number }> {
  if (!roots.some((r) => canonicalize(r) === resolved)) {
    roots.push(resolved);
  }
  const name = path.basename(resolved) || resolved;
  return [
    { path: resolved, name, lastUsedAt: Date.now() },
    ...recentWorkspaces.filter((w) => w.path !== resolved),
  ].slice(0, 10);
}

export function listWorkspaceDirectory(
  activeWorkspaceRoot: string,
  roots: readonly string[],
  rawDir: string,
): WorkspaceListResult {
  let resolved: string;
  let root: string;
  try {
    ({ root, resolved } = resolveSafeWorkspacePath(activeWorkspaceRoot, roots, rawDir));
  } catch (err) {
    return {
      ok: false,
      notice: `无法列出目录：${err instanceof Error ? err.message : String(err)}`,
    };
  }
  let dirents: fs.Dirent[];
  try {
    const st = fs.statSync(resolved);
    if (!st.isDirectory()) {
      return { ok: false, notice: `目标不是目录：${rawDir}` };
    }
    dirents = fs.readdirSync(resolved, { withFileTypes: true });
  } catch (err) {
    return {
      ok: false,
      notice: `无法读取目录：${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const relDir = toRelPosix(root, resolved);
  const entries: WorkspaceDirEntry[] = [];
  for (const d of dirents) {
    if (FS_IGNORED_NAMES.has(d.name)) continue;
    const full = path.join(resolved, d.name);
    let kind: 'dir' | 'file';
    let size: number | undefined;
    if (d.isDirectory()) {
      kind = 'dir';
    } else if (d.isFile()) {
      kind = 'file';
      try {
        size = fs.statSync(full).size;
      } catch {
        /* 忽略单文件 stat 失败 */
      }
    } else if (d.isSymbolicLink()) {
      try {
        resolveSafeWorkspacePath(activeWorkspaceRoot, roots, full);
        const st = fs.statSync(full);
        kind = st.isDirectory() ? 'dir' : 'file';
        if (kind === 'file') size = st.size;
      } catch {
        continue;
      }
    } else {
      continue;
    }
    const relPath = relDir ? `${relDir}/${d.name}` : d.name;
    entries.push({
      name: d.name,
      path: relPath,
      kind,
      ...(size !== undefined ? { size } : {}),
    });
  }
  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return { ok: true, dir: relDir, entries: entries.slice(0, MAX_FS_LIST_ENTRIES) };
}

export function readWorkspaceFilePreview(
  activeWorkspaceRoot: string,
  roots: readonly string[],
  rawPath: string,
): WorkspaceFileReadResult {
  if (!rawPath) {
    return { ok: false, notice: '缺少文件路径' };
  }
  let resolved: string;
  let root: string;
  try {
    ({ root, resolved } = resolveSafeWorkspacePath(activeWorkspaceRoot, roots, rawPath));
  } catch (err) {
    return {
      ok: false,
      notice: `无法读取文件：${err instanceof Error ? err.message : String(err)}`,
    };
  }
  let st: fs.Stats;
  try {
    st = fs.statSync(resolved);
    if (!st.isFile()) {
      return { ok: false, notice: `目标不是普通文件：${rawPath}` };
    }
  } catch (err) {
    return {
      ok: false,
      notice: `无法读取文件：${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const relPath = toRelPosix(root, resolved) || path.basename(resolved);
  const ext = path.extname(resolved).toLowerCase();
  const mimeType = IMAGE_EXT_MIME[ext];
  if (mimeType) {
    if (st.size > MAX_FS_IMAGE_BYTES) {
      return { ok: false, notice: `图片文件超过 2MB 预览上限，无法直接预览：${relPath}` };
    }
    try {
      const content = fs.readFileSync(resolved).toString('base64');
      return {
        ok: true,
        payload: {
          path: relPath,
          content,
          truncated: false,
          isImage: true,
          mimeType,
        },
      };
    } catch (err) {
      return {
        ok: false,
        notice: `无法读取图片：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  try {
    const read = readTextCapped(resolved, MAX_FS_READ_BYTES);
    return {
      ok: true,
      payload: {
        path: relPath,
        content: read.content,
        truncated: read.truncated,
      },
    };
  } catch (err) {
    return {
      ok: false,
      notice: `无法读取文件：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function resolveWorkspaceFileMentions(
  activeWorkspaceRoot: string,
  roots: readonly string[],
  mentions: Array<{ kind?: string; label?: string; path?: string }> | undefined,
): Attachment[] {
  if (!Array.isArray(mentions) || mentions.length === 0) return [];
  const out: Attachment[] = [];
  const seen = new Set<string>();
  for (const m of mentions) {
    if (!m || m.kind !== 'file' || typeof m.path !== 'string' || !m.path.trim()) continue;
    try {
      const resolved =
        path.isAbsolute(m.path) && roots.length > 1
          ? assertPathInsideAny(roots, m.path).resolved
          : assertPathInside(activeWorkspaceRoot, m.path);
      const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      if (seen.has(key)) continue;
      seen.add(key);
      const read = readTextCapped(resolved, MAX_MENTION_FILE_BYTES);
      const label = m.label?.trim() || path.basename(resolved);
      out.push({
        kind: 'file',
        path: resolved,
        name: `@${label}`,
        ...(read.truncated ? { contentOmitted: true } : { content: read.content }),
      });
    } catch {
      /* 越界或不可读文件跳过 */
    }
  }
  return out;
}

export async function queryWorkspaceMentions(
  activeWorkspaceRoot: string,
  query: string,
): Promise<WorkspaceMentionItem[]> {
  const q = query.trim().toLowerCase();
  const found = await globFiles(activeWorkspaceRoot, [], '*', { maxResults: 200 });
  const items: WorkspaceMentionItem[] = [];
  for (const abs of found.files) {
    const rel = path.relative(activeWorkspaceRoot, abs).replace(/\\/g, '/');
    const label = path.basename(abs) || rel;
    if (q && !label.toLowerCase().includes(q) && !rel.toLowerCase().includes(q)) continue;
    items.push({ id: rel, kind: 'file', label, detail: rel, path: abs });
    if (items.length >= MAX_MENTION_RESULTS) break;
  }
  return items;
}

export function parseGitStatusPorcelain(stdout: string): {
  branch: string;
  files: Array<{ status: string; path: string }>;
} {
  let branch = '';
  const files: Array<{ status: string; path: string }> = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    if (rawLine.startsWith('## ')) {
      const rest = rawLine.slice(3).trim();
      const noCommits =
        /^No commits yet on (.+)$/.exec(rest) ?? /^Initial commit on (.+)$/.exec(rest);
      if (noCommits) {
        branch = noCommits[1].trim();
      } else if (rest.startsWith('HEAD (')) {
        branch = 'HEAD';
      } else {
        branch = rest.split('...')[0].split(' ')[0].trim();
      }
      continue;
    }
    if (rawLine.length < 4) continue;
    const status = rawLine.slice(0, 2).trim() || rawLine.slice(0, 2);
    let filePath = rawLine.slice(3).trim();
    const arrowIdx = filePath.indexOf(' -> ');
    if (arrowIdx >= 0) {
      filePath = filePath.slice(arrowIdx + 4).trim();
    }
    if (filePath.startsWith('"') && filePath.endsWith('"') && filePath.length >= 2) {
      filePath = filePath.slice(1, -1);
    }
    if (filePath) {
      files.push({ status, path: filePath });
    }
  }
  return { branch, files };
}

export function buildUntrackedDiff(relPath: string, content: string): string {
  const lines = content.split(/\r?\n/);
  const body = lines.map((l) => `+${l}`).join('\n');
  return `--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@\n${body}`;
}

export async function queryGitStatus(workspaceRoot: string): Promise<GitStatusResult> {
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain=v1', '-b'], {
      cwd: workspaceRoot,
      windowsHide: true,
      maxBuffer: MAX_GIT_BUFFER_BYTES,
    });
    const parsed = parseGitStatusPorcelain(stdout);
    return { available: true, branch: parsed.branch, files: parsed.files };
  } catch {
    return { available: false, branch: '', files: [] };
  }
}

export async function queryGitDiff(
  activeWorkspaceRoot: string,
  roots: readonly string[],
  rawPath: string,
): Promise<GitDiffResult> {
  if (!rawPath) {
    try {
      const { stdout } = await execFileAsync('git', ['diff'], {
        cwd: activeWorkspaceRoot,
        windowsHide: true,
        maxBuffer: MAX_GIT_BUFFER_BYTES,
      });
      const diff =
        stdout.length > MAX_GIT_DIFF_CHARS ? stdout.slice(0, MAX_GIT_DIFF_CHARS) : stdout;
      return { ok: true, payload: { path: '', diff } };
    } catch {
      return { ok: true, payload: { path: '', diff: '' } };
    }
  }
  if (rawPath.startsWith('-')) {
    return { ok: false, notice: '无效的文件路径：路径不能以 "-" 开头' };
  }
  let resolved: string;
  let root: string;
  try {
    ({ root, resolved } = resolveSafeWorkspacePath(activeWorkspaceRoot, roots, rawPath));
  } catch (err) {
    return {
      ok: false,
      notice: `无法获取 Diff：${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const relPath = toRelPosix(root, resolved);
  if (!relPath || relPath.startsWith('-') || relPath.startsWith('..')) {
    return { ok: false, notice: '无效的 Diff 目标路径' };
  }
  let diff: string;
  try {
    const res = await execFileAsync('git', ['diff', '--', relPath], {
      cwd: activeWorkspaceRoot,
      windowsHide: true,
      maxBuffer: MAX_GIT_BUFFER_BYTES,
    });
    diff = res.stdout;
    if (!diff) {
      const staged = await execFileAsync('git', ['diff', '--cached', '--', relPath], {
        cwd: activeWorkspaceRoot,
        windowsHide: true,
        maxBuffer: MAX_GIT_BUFFER_BYTES,
      });
      diff = staged.stdout;
    }
  } catch {
    diff = '';
  }
  let oldContent: string | undefined;
  let newContent: string | undefined;
  if (!diff) {
    try {
      const st = fs.statSync(resolved);
      if (st.isFile()) {
        const read = readTextCapped(resolved, MAX_FS_READ_BYTES);
        oldContent = '';
        newContent = read.content;
        diff = buildUntrackedDiff(relPath, read.content);
      }
    } catch {
      /* 文件可能已删除或不可读 */
    }
  }
  if (diff.length > MAX_GIT_DIFF_CHARS) {
    diff = diff.slice(0, MAX_GIT_DIFF_CHARS);
  }
  return {
    ok: true,
    payload: {
      path: relPath,
      diff,
      ...(oldContent !== undefined ? { oldContent } : {}),
      ...(newContent !== undefined ? { newContent } : {}),
    },
  };
}

export function buildServicesStatusPayload(opts: {
  activeWorkspaceRoot: string;
  roots: readonly string[];
  daemonSnapshot: ServicesListResult | null;
  worktreeSupported: boolean;
  agent: 'mock' | 'real' | undefined;
  model: string | undefined;
}) {
  const { activeWorkspaceRoot, roots, daemonSnapshot, worktreeSupported, agent, model } = opts;
  const harness = loadHarnessConfig(activeWorkspaceRoot);
  const decl = loadDeclarativeHooks(activeWorkspaceRoot);
  const detected = detectVerifyCommands(activeWorkspaceRoot, harness.config);
  const { sandbox, warnings } = detectSandbox(roots);

  const daemonServices = daemonSnapshot?.services ?? [];
  const registeredTools = daemonSnapshot?.tools ?? [];
  const registeredContextProviders = daemonSnapshot?.contextProviders ?? [];
  const registeredHooks = daemonSnapshot?.hooks ?? [];
  const liveRegistry = Boolean(daemonSnapshot);

  const coreServices = daemonServices.filter((s) => s.kind === 'core');
  const readyCoreCount = coreServices.filter((s) => s.status === 'ready').length;
  const hasDegradedCore = coreServices.some((s) => s.status === 'degraded');
  const coreStatus: 'ready' | 'degraded' | 'idle' | 'disabled' = !liveRegistry
    ? 'degraded'
    : coreServices.length === 0
      ? 'idle'
      : hasDegradedCore
        ? 'degraded'
        : readyCoreCount > 0
          ? 'ready'
          : 'disabled';

  const sandboxService = daemonServices.find((s) => s.name === 'sandbox');
  const daemonSandboxMode =
    typeof sandboxService?.meta?.mode === 'string' ? sandboxService.meta.mode : undefined;
  const daemonSandboxWarnings = Array.isArray(sandboxService?.meta?.warnings)
    ? sandboxService.meta.warnings.filter((w): w is string => typeof w === 'string')
    : undefined;
  const effectiveSandboxMode = daemonSandboxMode ?? sandbox.kind;
  const effectiveSandboxWarnings = daemonSandboxWarnings ?? warnings;
  const sandboxSlotStatus: 'ready' | 'degraded' | 'disabled' =
    sandboxService?.status ?? (effectiveSandboxWarnings.length === 0 ? 'ready' : 'degraded');

  return {
    workspaceRoot: activeWorkspaceRoot,
    harnessConfigSource: harness.source ?? null,
    harnessWarnings: harness.warnings,
    protectedPaths: harness.config.protectedPaths ?? [],
    verifyCommands: detected.map((d) => ({
      name: d.name,
      command: d.command,
      source: d.source,
    })),
    sandboxMode: effectiveSandboxMode,
    sandboxWarnings: effectiveSandboxWarnings,
    worktreeSupported,
    agent: agent ?? 'mock',
    model: model ?? '',
    daemonServices,
    registeredTools,
    registeredContextProviders,
    registeredHooks,
    declarativeHooks: {
      source: decl.source ?? null,
      count: decl.hooks.length,
      warnings: decl.warnings,
    },
    liveRegistry,
    slots: [
      {
        name: 'core',
        label: liveRegistry
          ? `内核运行时服务（${readyCoreCount}/${coreServices.length} 就绪）`
          : '内核运行时服务（未连接实时注册表）',
        status: coreStatus,
        count: readyCoreCount,
      },
      {
        name: 'tools',
        label: '扩展工具槽',
        status: liveRegistry && registeredTools.length > 0 ? 'ready' : 'idle',
        count: registeredTools.length,
      },
      {
        name: 'context',
        label: '上下文提供者槽',
        status: liveRegistry && registeredContextProviders.length > 0 ? 'ready' : 'idle',
        count: registeredContextProviders.length,
      },
      {
        name: 'hooks',
        label: '生命周期钩子槽',
        status: liveRegistry && registeredHooks.length > 0 ? 'ready' : 'idle',
        count: registeredHooks.length,
      },
      {
        name: 'verify',
        label: '工程校验槽',
        status: detected.length > 0 ? 'ready' : 'idle',
        count: detected.length,
      },
      {
        name: 'sandbox',
        label: `命令沙箱（${effectiveSandboxMode}）`,
        status: sandboxSlotStatus,
        count: sandboxSlotStatus === 'ready' ? 1 : 0,
      },
    ],
  };
}

export async function runWorkspaceVerifyChecks(
  activeWorkspaceRoot: string,
  roots: readonly string[],
  checks: unknown,
  verifyRunner?: CommandRunner,
): Promise<{ ok: boolean; results: VerifyCheckResult[]; digest: string }> {
  const harness = loadHarnessConfig(activeWorkspaceRoot);
  const allSpecs = detectVerifyCommands(activeWorkspaceRoot, harness.config);
  const requested = Array.isArray(checks)
    ? checks
        .filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
        .map((c) => c.trim())
    : [];
  const specs =
    requested.length > 0 ? allSpecs.filter((s) => requested.includes(s.name)) : allSpecs;
  const { sandbox } = detectSandbox(roots);
  const results: VerifyCheckResult[] = [];
  for (const spec of specs) {
    const policy = evaluateCommandPolicy(spec.command, {});
    if (!policy.allowed || !isDevModeAutoApprovable(spec.command)) {
      results.push({
        name: spec.name,
        command: spec.command,
        ok: false,
        exitCode: -1,
        durationMs: 0,
        output: '非安全只读/验证命令，已拒绝在工作台一键直跑，请在对话中经审批执行',
      });
      continue;
    }
    const run = await executeCommand(spec.command, activeWorkspaceRoot, {
      sandbox,
      runner: verifyRunner,
      timeoutMs: 60_000,
    });
    results.push({
      name: spec.name,
      command: spec.command,
      ok: run.ok,
      exitCode: run.ok ? 0 : 1,
      durationMs: run.durationMs,
      output: run.output,
    });
  }
  const ok = results.length > 0 && results.every((r) => r.ok);
  const digest = formatVerifyDigest(results);
  return { ok, results, digest };
}

export async function pickLocalDirectory(): Promise<string | null> {
  const timeout = 120_000;
  if (process.platform === 'win32') {
    const ps = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$f = New-Object System.Windows.Forms.FolderBrowserDialog',
      "$f.Description = 'Select CodeHelm Workspace Folder'",
      '$f.ShowNewFolderButton = $true',
      'if ($f.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($f.SelectedPath) }',
    ].join('; ');
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-STA', '-Command', ps],
      { timeout, windowsHide: true },
    );
    const trimmed = stdout.trim();
    return trimmed || null;
  }
  if (process.platform === 'darwin') {
    const { stdout } = await execFileAsync(
      'osascript',
      ['-e', 'POSIX path of (choose folder with prompt "Select CodeHelm Workspace Folder")'],
      { timeout },
    );
    const trimmed = stdout.trim();
    return trimmed || null;
  }
  const { stdout } = await execFileAsync(
    'zenity',
    ['--file-selection', '--directory', '--title=Select CodeHelm Workspace Folder'],
    { timeout },
  );
  const trimmed = stdout.trim();
  return trimmed || null;
}

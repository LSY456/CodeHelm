/**
 * Git Worktree 任务隔离管理器（Spec 002）。
 *
 * 目标：为高风险重构或并行任务创建独立的 `.codehelm/worktrees/<safeSessionId>/` 工作树
 * 与临时分支 `codehelm/wt-<shortId>`，在安全前置校验通过的前提下，支撑差异审阅（`diffSession`）、
 * 主工作区清洁合并与冲突原子回退（`mergeSession`）、显式丢弃（`discardSession`）以及重启孤儿对账
 * （`listWorktrees`）。
 *
 * 安全基线：
 *  - 零外部依赖：所有 Git 调用严格通过 `execFile('git', args, { shell: false })` + `--` 分隔；
 *  - 路径防线：拒绝非法会话 ID、`..` 穿越、非仓库根、空仓库与收紧型 `allowedDirs`；
 *  - 权限收紧：`.codehelm/worktrees` 目录及 `registry.json` 按 `0700`/`0600` + Windows ACL 加固；
 *  - 原子冲突回退：`worktree.merge` 前校验编辑器脏文档与主工作区清洁状态，遇冲突立即 `reset --merge`
 *    或 `merge --abort` 恢复主工作区并完整保留工作树。
 */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { codehelmDirPath, ensureCodeHelmDir, hardenCodeHelmDirAcl } from '../../shared/codehelmDir';
import {
  ERROR_CODES,
  MAX_ACTIVE_WORKTREES,
  WorktreeDiffResult,
  WorktreeDiscardResult,
  WorktreeFileChange,
  WorktreeInfo,
  WorktreeMergeResult,
  WorktreeMergeStrategy,
  WorktreeStatus,
} from '../../shared/protocol';
import { assertPathInside, isPathInside, pathKey } from './paths';

/** 单次 Git 子进程超时（毫秒）。 */
const GIT_TIMEOUT_MS = 30_000;
/** 单次 Git 输出缓冲区上限（字节）。 */
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
/** `worktree.diff` 统一 Diff 字符/字节截断阈值（128 KB）。 */
export const MAX_WORKTREE_DIFF_BYTES = 128 * 1024;
/** 隔离临时分支固定前缀（绝不由外部自由输入任意分支名）。 */
export const WORKTREE_BRANCH_PREFIX = 'codehelm/wt-';
/** 会话段严格白名单：须以字母或数字开头，避免 `--` 选项注入与目录穿越。 */
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * canonical 路径（跨来源比对用）。
 *
 * 必须用 `realpathSync.native`：Node 的 `realpathSync` 在 Windows 上不展开 8.3 短名，
 * 而 `git rev-parse --show-toplevel` / `worktree list` 返回长名。CI 的临时目录形如
 * `C:\Users\RUNNER~1\AppData\Local\Temp`，直接比较会把同一目录判成两个
 * （windows-latest 上 Worktree 用例因此全红）。native 走系统 API，才会把短名展开成长名。
 */
function canonPath(target: string): string {
  return fs.realpathSync.native(target);
}

export class WorktreeError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = 'WorktreeError';
  }
}

interface WorktreeRegistry {
  version: 1;
  entries: Record<string, WorktreeInfo>;
}

export interface WorktreeManagerOptions {
  workspaceRoot: string;
  workspaceRoots?: readonly string[];
  maxActiveWorktrees?: number;
}

export interface CreateWorktreeOptions {
  /** 当前连接声明的允许目录白名单；若非空且不覆盖主根，则 fail-closed 拒绝创建。 */
  allowedDirs?: readonly string[];
}

export interface MergeWorktreeOptions {
  strategy?: WorktreeMergeStrategy;
  cleanup?: boolean;
  /** 由 server 从 conn.dirty 提取的主工作区未保存文件路径（POSIX 或绝对路径）。 */
  dirtyPrimaryFiles?: readonly string[];
}

interface GitResult {
  stdout: string;
  stderr: string;
}

function runGit(cwd: string, args: readonly string[]): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args as string[],
      {
        cwd,
        shell: false,
        windowsHide: true,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = (stderr || err.message || '').trim();
          const wrapped = new Error(detail || `git ${args[0]} failed`) as Error & {
            stdout?: string;
            stderr?: string;
            code?: number | string;
          };
          wrapped.stdout = stdout;
          wrapped.stderr = stderr;
          wrapped.code = (err as { code?: number | string }).code;
          reject(wrapped);
          return;
        }
        resolve({ stdout: stdout ?? '', stderr: stderr ?? '' });
      },
    );
  });
}

async function tryGit(cwd: string, args: readonly string[]): Promise<GitResult | undefined> {
  try {
    return await runGit(cwd, args);
  } catch (err) {
    // diffsonar-ignore: 探测性质的 git 调用（如检测 detached HEAD 或可选清理）允许由调用方降级处理
    void err;
    return undefined;
  }
}

function validateSessionId(sessionId: string): string {
  if (!SAFE_SESSION_ID_RE.test(sessionId)) {
    throw new WorktreeError(
      ERROR_CODES.InvalidParams,
      `非法的会话 ID（仅允许字母、数字、下划线与连字符，1-64 位）：${sessionId}`,
    );
  }
  return sessionId;
}

function isUnarchivedStatus(status: WorktreeStatus): boolean {
  return status === 'active' || status === 'conflict' || status === 'orphaned';
}

function parseStatusEntries(porcelainZ: string): string[] {
  if (!porcelainZ) return [];
  const tokens = porcelainZ.split('\u0000');
  const paths: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const rec = tokens[i];
    if (!rec || rec.length < 4) continue;
    const xy = rec.slice(0, 2);
    const p = rec.slice(3);
    if (p) paths.push(p.replace(/\\/g, '/'));
    // `R` 或 `C` 在 `-z` 格式下会紧跟第二段源路径，必须跳过下一 token
    if (
      (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') &&
      i + 1 < tokens.length
    ) {
      i += 1;
    }
  }
  return [...new Set(paths)].sort((a, b) => a.localeCompare(b));
}

function parsePorcelainWorktreePaths(stdout: string): Set<string> {
  const out = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith('worktree ')) continue;
    const raw = line.slice('worktree '.length).trim();
    if (!raw) continue;
    try {
      out.add(pathKey(canonPath(raw)));
    } catch {
      out.add(pathKey(path.resolve(raw)));
    }
  }
  return out;
}

function formatUntrackedFileDiff(relPath: string, fullPath: string): string {
  let buf: Buffer;
  try {
    buf = fs.readFileSync(fullPath);
  } catch (err) {
    // diffsonar-ignore: 并发被删除的未跟踪文件跳过 diff 生成
    void err;
    return '';
  }
  if (buf.includes(0)) {
    return (
      `diff --git a/${relPath} b/${relPath}\n` +
      `new file mode 100644\n` +
      `Binary files /dev/null and b/${relPath} differ\n`
    );
  }
  const text = buf.toString('utf8');
  if (!text) {
    return `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n`;
  }
  const rawLines = text.split(/\r?\n/);
  const lines = text.endsWith('\n') || text.endsWith('\r\n') ? rawLines.slice(0, -1) : rawLines;
  const body = lines.map((l) => `+${l}`).join('\n');
  const noNewline = text.endsWith('\n') ? '' : '\n\\ No newline at end of file';
  return (
    `diff --git a/${relPath} b/${relPath}\n` +
    `new file mode 100644\n` +
    `--- /dev/null\n` +
    `+++ b/${relPath}\n` +
    `@@ -0,0 +1,${lines.length} @@\n` +
    `${body}${noNewline}\n`
  );
}

function countTextLines(fullPath: string): number {
  try {
    const buf = fs.readFileSync(fullPath);
    if (buf.length === 0 || buf.includes(0)) return 0;
    const text = buf.toString('utf8');
    const lines = text.split(/\r?\n/);
    return text.endsWith('\n') ? lines.length - 1 : lines.length;
  } catch {
    return 0;
  }
}

export class WorktreeManager {
  private readonly workspaceRoot: string;
  private readonly workspaceRoots: readonly string[];
  private readonly maxActiveWorktrees: number;

  constructor(opts: WorktreeManagerOptions) {
    this.workspaceRoot = path.resolve(opts.workspaceRoot);
    this.workspaceRoots =
      opts.workspaceRoots && opts.workspaceRoots.length > 0
        ? opts.workspaceRoots.map((r) => path.resolve(r))
        : [this.workspaceRoot];
    this.maxActiveWorktrees = Math.max(1, opts.maxActiveWorktrees ?? MAX_ACTIVE_WORKTREES);
  }

  private get worktreesDir(): string {
    return path.join(this.workspaceRoot, '.codehelm', 'worktrees');
  }

  private get registryPath(): string {
    return path.join(this.worktreesDir, 'registry.json');
  }

  private worktreePathFor(safeSessionId: string): string {
    return path.join(this.worktreesDir, safeSessionId);
  }

  private branchNameFor(safeSessionId: string): string {
    return `${WORKTREE_BRANCH_PREFIX}${safeSessionId}`;
  }

  private ensureStorageDir(): void {
    ensureCodeHelmDir(codehelmDirPath(this.workspaceRoot));
    fs.mkdirSync(this.worktreesDir, { recursive: true, mode: 0o700 });
    hardenCodeHelmDirAcl(this.worktreesDir);
  }

  private readRegistry(): WorktreeRegistry {
    try {
      const raw = fs.readFileSync(this.registryPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<WorktreeRegistry>;
      if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === 'object') {
        return { version: 1, entries: { ...parsed.entries } };
      }
    } catch (err) {
      // diffsonar-ignore: 首次使用或注册表损坏时安全退回空注册表，并在后续写入覆盖重建
      void err;
    }
    return { version: 1, entries: {} };
  }

  private writeRegistry(registry: WorktreeRegistry): void {
    this.ensureStorageDir();
    const tmp = `${this.registryPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(registry, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.renameSync(tmp, this.registryPath);
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(this.registryPath, 0o600);
      } catch (err) {
        // diffsonar-ignore: 非 POSIX 文件系统权限收紧失败不阻断落盘
        void err;
      }
    }
  }

  private async getGitUserFlags(cwd: string): Promise<string[]> {
    const name = await tryGit(cwd, ['config', '--get', 'user.name']);
    const email = await tryGit(cwd, ['config', '--get', 'user.email']);
    const flags: string[] = [];
    if (!name?.stdout.trim()) flags.push('-c', 'user.name=CodeHelm');
    if (!email?.stdout.trim()) flags.push('-c', 'user.email=codehelm@local');
    return flags;
  }

  private async ensureCommitInWorktree(wt: WorktreeInfo): Promise<boolean> {
    const st = await runGit(wt.path, ['status', '--porcelain=v1', '-z']);
    if (!st.stdout) {
      // 检查是否本来就有超出 baseCommit 的提交
      const ahead = await runGit(wt.path, ['rev-list', '--count', `${wt.baseCommit}..HEAD`]);
      return Number(ahead.stdout.trim()) > 0;
    }
    await runGit(wt.path, ['add', '-A']);
    const userFlags = await this.getGitUserFlags(wt.path);
    await runGit(wt.path, [
      ...userFlags,
      'commit',
      '-m',
      `CodeHelm worktree snapshot: ${wt.sessionId}`,
    ]);
    return true;
  }

  private async removeWorktreeAndBranch(wt: WorktreeInfo): Promise<void> {
    if (fs.existsSync(wt.path)) {
      await tryGit(this.workspaceRoot, ['worktree', 'remove', '--force', '--', wt.path]);
      if (fs.existsSync(wt.path)) {
        fs.rmSync(wt.path, { recursive: true, force: true });
      }
    }
    await tryGit(this.workspaceRoot, ['worktree', 'prune']);
    await tryGit(this.workspaceRoot, ['branch', '-D', '--', wt.branch]);
  }

  /** 读取单条已注册工作树信息。 */
  get(sessionId: string): WorktreeInfo | undefined {
    const safeId = SAFE_SESSION_ID_RE.test(sessionId) ? sessionId : '';
    if (!safeId) return undefined;
    const reg = this.readRegistry();
    const info = reg.entries[safeId];
    return info ? { ...info } : undefined;
  }

  /** 校验目标路径是否位于任意受托管的未归档工作树目录内；用于连接级 `file.read` 安全放行。 */
  resolveInManagedWorktree(target: string): string | undefined {
    if (!target || typeof target !== 'string' || !path.isAbsolute(target)) return undefined;
    const reg = this.readRegistry();
    for (const info of Object.values(reg.entries)) {
      if (!isUnarchivedStatus(info.status) || !fs.existsSync(info.path)) continue;
      try {
        return assertPathInside(info.path, target);
      } catch (err) {
        // diffsonar-ignore: 遍历候选工作树，未命中该工作树继续检查下一个
        void err;
      }
    }
    return undefined;
  }

  /** 为指定会话创建独立 Git Worktree 工作树与临时分支，任何前置校验或中途失败均 fail-closed 并零残余回滚。 */
  async createForSession(
    sessionId: string,
    opts: CreateWorktreeOptions = {},
  ): Promise<WorktreeInfo> {
    const safeId = validateSessionId(sessionId);

    if (this.workspaceRoots.length > 1) {
      throw new WorktreeError(
        ERROR_CODES.InvalidParams,
        '多根工作区暂不支持 Git Worktree 隔离，请在单一 Git 仓库窗口内启用',
      );
    }

    let rootCanon: string;
    try {
      rootCanon = canonPath(this.workspaceRoot);
    } catch {
      throw new WorktreeError(ERROR_CODES.InvalidParams, `工作区目录不存在：${this.workspaceRoot}`);
    }

    if (opts.allowedDirs && opts.allowedDirs.length > 0) {
      const coversRoot = opts.allowedDirs.some((dir) => {
        try {
          return isPathInside(canonPath(dir), rootCanon);
        } catch {
          return false;
        }
      });
      if (!coversRoot) {
        throw new WorktreeError(
          ERROR_CODES.PathOutsideWorkspace,
          '当前连接已收紧目录白名单（allowedDirs），不允许创建整仓 Git Worktree',
        );
      }
    }

    const topRes = await tryGit(rootCanon, ['rev-parse', '--show-toplevel']);
    if (!topRes?.stdout.trim()) {
      throw new WorktreeError(
        ERROR_CODES.InvalidParams,
        '当前工作区不是有效的 Git 仓库，无法开启 Worktree 隔离模式',
      );
    }
    const repoTopCanon = canonPath(topRes.stdout.trim());
    if (pathKey(repoTopCanon) !== pathKey(rootCanon)) {
      throw new WorktreeError(
        ERROR_CODES.InvalidParams,
        `当前工作区不是 Git 仓库根目录（仓库根为 ${repoTopCanon}），暂不支持在子目录启用 Worktree 隔离`,
      );
    }

    const headRes = await tryGit(rootCanon, ['rev-parse', '--verify', 'HEAD']);
    const baseCommit = headRes?.stdout.trim();
    if (!baseCommit) {
      throw new WorktreeError(
        ERROR_CODES.InvalidParams,
        '当前 Git 仓库尚无任何提交（HEAD 不存在），请先创建初始提交后再使用隔离模式',
      );
    }
    const symRes = await tryGit(rootCanon, ['symbolic-ref', '--short', '-q', 'HEAD']);
    const baseBranch = symRes?.stdout.trim() || 'HEAD';

    const reg = this.readRegistry();
    const existing = reg.entries[safeId];
    if (existing && isUnarchivedStatus(existing.status) && fs.existsSync(existing.path)) {
      throw new WorktreeError(
        ERROR_CODES.Busy,
        `会话 ${safeId} 已绑定未清理的 Worktree（${existing.branch}）`,
      );
    }

    const activeCount = Object.values(reg.entries).filter(
      (e) => e.sessionId !== safeId && isUnarchivedStatus(e.status) && fs.existsSync(e.path),
    ).length;
    if (activeCount >= this.maxActiveWorktrees) {
      throw new WorktreeError(
        ERROR_CODES.Busy,
        `未清理的隔离 Worktree 数量已达上限（${this.maxActiveWorktrees} 个），请先合并或丢弃闲置工作树`,
      );
    }

    this.ensureStorageDir();
    const rawWtPath = this.worktreePathFor(safeId);
    const branch = this.branchNameFor(safeId);
    if (fs.existsSync(rawWtPath)) {
      fs.rmSync(rawWtPath, { recursive: true, force: true });
    }
    await tryGit(rootCanon, ['worktree', 'prune']);
    await tryGit(rootCanon, ['branch', '-D', '--', branch]);

    try {
      await runGit(rootCanon, ['worktree', 'add', '-b', branch, '--', rawWtPath, baseCommit]);
      const wtCanon = canonPath(rawWtPath);
      const now = Date.now();
      const info: WorktreeInfo = {
        sessionId: safeId,
        path: wtCanon,
        branch,
        baseBranch,
        baseCommit,
        status: 'active',
        createdAt: now,
        updatedAt: now,
      };
      reg.entries[safeId] = info;
      this.writeRegistry(reg);
      return { ...info };
    } catch (err) {
      await tryGit(rootCanon, ['worktree', 'remove', '--force', '--', rawWtPath]);
      if (fs.existsSync(rawWtPath)) {
        fs.rmSync(rawWtPath, { recursive: true, force: true });
      }
      await tryGit(rootCanon, ['worktree', 'prune']);
      await tryGit(rootCanon, ['branch', '-D', '--', branch]);
      const msg = err instanceof Error ? err.message : String(err);
      throw new WorktreeError(ERROR_CODES.InternalError, `创建 Git Worktree 失败：${msg}`);
    }
  }

  /** 获取隔离工作树相对创建基线 `baseCommit` 的全部改动（含已提交、未暂存修改及未跟踪文件）。 */
  async diffSession(sessionId: string): Promise<WorktreeDiffResult> {
    const safeId = validateSessionId(sessionId);
    const reg = this.readRegistry();
    const wt = reg.entries[safeId];
    if (!wt || !isUnarchivedStatus(wt.status) || !fs.existsSync(wt.path)) {
      throw new WorktreeError(ERROR_CODES.NotFound, `未找到会话 ${safeId} 的有效隔离工作树`);
    }

    const nameStatus = await runGit(wt.path, [
      'diff',
      '--name-status',
      '--find-renames',
      wt.baseCommit,
      '--',
    ]);
    const numstat = await runGit(wt.path, [
      'diff',
      '--numstat',
      '--find-renames',
      wt.baseCommit,
      '--',
    ]);
    const untrackedRes = await runGit(wt.path, [
      'ls-files',
      '--others',
      '--exclude-standard',
      '-z',
    ]);

    const statByPath = new Map<string, { additions: number; deletions: number }>();
    for (const line of numstat.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const adds = parts[0] === '-' ? 0 : Number(parts[0]) || 0;
      const dels = parts[1] === '-' ? 0 : Number(parts[1]) || 0;
      const filePath = (parts[parts.length - 1] ?? '').trim();
      if (filePath) statByPath.set(filePath, { additions: adds, deletions: dels });
    }

    const files: WorktreeFileChange[] = [];
    const seen = new Set<string>();
    for (const line of nameStatus.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const cols = line.split('\t');
      const code = cols[0] ?? '';
      const kind = code[0];
      if (kind === 'R' && cols.length >= 3) {
        const oldPath = cols[1];
        const newPath = cols[2];
        const st = statByPath.get(newPath) ?? { additions: 0, deletions: 0 };
        files.push({
          path: newPath,
          oldPath,
          status: 'renamed',
          additions: st.additions,
          deletions: st.deletions,
        });
        seen.add(newPath);
        continue;
      }
      const p = cols[1];
      if (!p) continue;
      const st = statByPath.get(p) ?? { additions: 0, deletions: 0 };
      const status: WorktreeFileChange['status'] =
        kind === 'A' ? 'added' : kind === 'D' ? 'deleted' : 'modified';
      files.push({
        path: p,
        status,
        additions: st.additions,
        deletions: st.deletions,
      });
      seen.add(p);
    }

    const untrackedPaths = untrackedRes.stdout
      .split('\u0000')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const rel of untrackedPaths) {
      if (seen.has(rel)) continue;
      seen.add(rel);
      const full = path.join(wt.path, rel);
      files.push({
        path: rel,
        status: 'untracked',
        additions: countTextLines(full),
        deletions: 0,
      });
    }

    files.sort((a, b) => a.path.localeCompare(b.path));

    let totalAdditions = 0;
    let totalDeletions = 0;
    for (const f of files) {
      totalAdditions += f.additions;
      totalDeletions += f.deletions;
    }

    const rawDiff = await runGit(wt.path, ['diff', wt.baseCommit, '--']);
    const chunks: string[] = [];
    if (rawDiff.stdout) chunks.push(rawDiff.stdout);
    for (const rel of untrackedPaths) {
      const piece = formatUntrackedFileDiff(rel, path.join(wt.path, rel));
      if (piece) chunks.push(piece);
    }
    let combined = chunks.join('');
    let truncated = false;
    if (Buffer.byteLength(combined, 'utf8') > MAX_WORKTREE_DIFF_BYTES) {
      const sliced = Buffer.from(combined, 'utf8').subarray(0, MAX_WORKTREE_DIFF_BYTES);
      combined = sliced.toString('utf8') + '\n…（Diff 超出 128 KB 上限，已截断）';
      truncated = true;
    }

    return {
      sessionId: safeId,
      branch: wt.branch,
      baseCommit: wt.baseCommit,
      files,
      diff: combined,
      truncated,
      totalAdditions,
      totalDeletions,
    };
  }

  /**
   * 将隔离工作树改动安全合入主工作区。
   * 合并前严格检验主工作区无编辑器未保存脏文件且无未提交 Git 改动；
   * 遇冲突立即原子回退主工作区状态并完整保留隔离工作树。
   */
  async mergeSession(
    sessionId: string,
    opts: MergeWorktreeOptions = {},
  ): Promise<WorktreeMergeResult> {
    const safeId = validateSessionId(sessionId);
    const strategy: WorktreeMergeStrategy = opts.strategy === 'merge' ? 'merge' : 'squash';
    const cleanup = opts.cleanup !== false;

    const reg = this.readRegistry();
    const wt = reg.entries[safeId];
    if (!wt || !isUnarchivedStatus(wt.status) || !fs.existsSync(wt.path)) {
      throw new WorktreeError(ERROR_CODES.NotFound, `未找到会话 ${safeId} 的有效隔离工作树`);
    }

    const dirtyEditor = [...new Set(opts.dirtyPrimaryFiles ?? [])].filter(Boolean);
    if (dirtyEditor.length > 0) {
      return {
        ok: false,
        strategy,
        mergedFiles: [],
        conflictFiles: [],
        dirtyFiles: dirtyEditor,
        cleanedUp: false,
        message: '主工作区存在未保存的编辑器改动，请先保存或放弃后再合并',
      };
    }

    const rootStatus = await runGit(this.workspaceRoot, ['status', '--porcelain=v1', '-z']);
    const dirtyGit = parseStatusEntries(rootStatus.stdout);
    if (dirtyGit.length > 0) {
      return {
        ok: false,
        strategy,
        mergedFiles: [],
        conflictFiles: [],
        dirtyFiles: dirtyGit,
        cleanedUp: false,
        message: '主工作区存在未提交的 Git 改动，请先提交、暂存或清理后再合并',
      };
    }

    const hasChanges = await this.ensureCommitInWorktree(wt);
    if (!hasChanges) {
      let cleanedUp = false;
      if (cleanup) {
        await this.removeWorktreeAndBranch(wt);
        wt.status = 'merged';
        wt.updatedAt = Date.now();
        this.writeRegistry(reg);
        cleanedUp = true;
      }
      return {
        ok: true,
        strategy,
        mergedFiles: [],
        conflictFiles: [],
        dirtyFiles: [],
        cleanedUp,
        message: '隔离工作树没有需要合并的新改动',
      };
    }

    if (strategy === 'squash') {
      try {
        await runGit(this.workspaceRoot, ['merge', '--squash', '--no-commit', '--', wt.branch]);
      } catch (err) {
        const unmerged = await tryGit(this.workspaceRoot, [
          'diff',
          '--name-only',
          '--diff-filter=U',
        ]);
        const conflictFiles = (unmerged?.stdout ?? '')
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        await tryGit(this.workspaceRoot, ['reset', '--merge']);
        await tryGit(this.workspaceRoot, ['reset', '--hard', 'HEAD']);
        const squashMsg = path.join(this.workspaceRoot, '.git', 'SQUASH_MSG');
        if (fs.existsSync(squashMsg)) {
          fs.rmSync(squashMsg, { force: true });
        }
        wt.status = 'conflict';
        wt.updatedAt = Date.now();
        this.writeRegistry(reg);
        const detail = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          strategy,
          mergedFiles: [],
          conflictFiles,
          dirtyFiles: [],
          cleanedUp: false,
          message:
            conflictFiles.length > 0
              ? `合并冲突已中止并原子还原主工作区（冲突文件：${conflictFiles.join(', ')}），隔离工作树改动已完整保留`
              : `合并失败并已原子还原主工作区：${detail}`,
        };
      }

      const mergedRes = await runGit(this.workspaceRoot, ['diff', '--cached', '--name-only']);
      const mergedFiles = mergedRes.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const squashMsg = path.join(this.workspaceRoot, '.git', 'SQUASH_MSG');
      if (fs.existsSync(squashMsg)) {
        fs.rmSync(squashMsg, { force: true });
      }
      let cleanedUp = false;
      if (cleanup) {
        await this.removeWorktreeAndBranch(wt);
        cleanedUp = true;
      }
      wt.status = 'merged';
      wt.updatedAt = Date.now();
      this.writeRegistry(reg);
      return {
        ok: true,
        strategy,
        mergedFiles,
        conflictFiles: [],
        dirtyFiles: [],
        cleanedUp,
        message: `已将 ${mergedFiles.length} 个文件的隔离改动合并到主工作区（待审阅提交）`,
      };
    }

    // strategy === 'merge'
    const userFlags = await this.getGitUserFlags(this.workspaceRoot);
    try {
      await runGit(this.workspaceRoot, [
        ...userFlags,
        'merge',
        '--no-ff',
        '-m',
        `Merge CodeHelm worktree ${wt.branch}`,
        '--',
        wt.branch,
      ]);
    } catch (err) {
      const unmerged = await tryGit(this.workspaceRoot, ['diff', '--name-only', '--diff-filter=U']);
      const conflictFiles = (unmerged?.stdout ?? '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      await tryGit(this.workspaceRoot, ['merge', '--abort']);
      await tryGit(this.workspaceRoot, ['reset', '--merge']);
      wt.status = 'conflict';
      wt.updatedAt = Date.now();
      this.writeRegistry(reg);
      const detail = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        strategy,
        mergedFiles: [],
        conflictFiles,
        dirtyFiles: [],
        cleanedUp: false,
        message:
          conflictFiles.length > 0
            ? `合并冲突已中止并原子还原主工作区（冲突文件：${conflictFiles.join(', ')}），隔离工作树改动已完整保留`
            : `合并失败并已原子还原主工作区：${detail}`,
      };
    }

    const headShaRes = await runGit(this.workspaceRoot, ['rev-parse', 'HEAD']);
    const commitSha = headShaRes.stdout.trim();
    const mergedTree = await runGit(this.workspaceRoot, [
      'diff-tree',
      '--no-commit-id',
      '--name-only',
      '-r',
      commitSha,
    ]);
    const mergedFiles = mergedTree.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    let cleanedUp = false;
    if (cleanup) {
      await this.removeWorktreeAndBranch(wt);
      cleanedUp = true;
    }
    wt.status = 'merged';
    wt.mergedCommitSha = commitSha;
    wt.updatedAt = Date.now();
    this.writeRegistry(reg);
    return {
      ok: true,
      strategy,
      mergedFiles,
      conflictFiles: [],
      dirtyFiles: [],
      cleanedUp,
      commitSha,
      message: `已创建合并提交 ${commitSha.slice(0, 8)}，合入 ${mergedFiles.length} 个文件`,
    };
  }

  /** 彻底丢弃指定隔离工作树目录与临时分支，主工作区保持零改动。 */
  async discardSession(sessionId: string): Promise<WorktreeDiscardResult> {
    const safeId = validateSessionId(sessionId);
    const reg = this.readRegistry();
    const wt = reg.entries[safeId];
    if (!wt) {
      throw new WorktreeError(ERROR_CODES.NotFound, `未找到会话 ${safeId} 的隔离工作树记录`);
    }
    await this.removeWorktreeAndBranch(wt);
    wt.status = 'discarded';
    wt.updatedAt = Date.now();
    this.writeRegistry(reg);
    return {
      ok: true,
      removedPath: wt.path,
      removedBranch: wt.branch,
      message: `已丢弃隔离工作树与临时分支 ${wt.branch}`,
    };
  }

  /**
   * 列出当前工作区仍存在的隔离工作树，并与 `git worktree list --porcelain` 对账：
   * 进程重启后仍在磁盘上、但内存会话已消失的工作树自动标为 `orphaned`。
   */
  async listWorktrees(activeSessionIds: ReadonlySet<string>): Promise<WorktreeInfo[]> {
    const reg = this.readRegistry();
    const porcelain = await tryGit(this.workspaceRoot, ['worktree', 'list', '--porcelain']);
    const liveGitPaths = porcelain
      ? parsePorcelainWorktreePaths(porcelain.stdout)
      : new Set<string>();
    let dirtyRegistry = false;
    const out: WorktreeInfo[] = [];

    for (const entry of Object.values(reg.entries)) {
      if (!isUnarchivedStatus(entry.status)) continue;
      let existsOnDisk = fs.existsSync(entry.path);
      if (existsOnDisk && liveGitPaths.size > 0) {
        let canon = entry.path;
        try {
          canon = canonPath(entry.path);
        } catch {
          existsOnDisk = false;
        }
        if (existsOnDisk && !liveGitPaths.has(pathKey(canon))) {
          // 目录残存但已不在 git worktree 记录中，仍允许继续通过 discard 清理
          existsOnDisk = true;
        }
      }
      if (!existsOnDisk) {
        entry.status = 'discarded';
        entry.updatedAt = Date.now();
        dirtyRegistry = true;
        continue;
      }
      if (entry.status === 'active' && !activeSessionIds.has(entry.sessionId)) {
        entry.status = 'orphaned';
        entry.updatedAt = Date.now();
        dirtyRegistry = true;
      }
      out.push({ ...entry });
    }

    if (dirtyRegistry) {
      this.writeRegistry(reg);
    }
    out.sort((a, b) => b.createdAt - a.createdAt);
    return out;
  }
}

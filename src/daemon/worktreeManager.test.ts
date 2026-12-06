import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { ERROR_CODES } from '../../shared/protocol';
import { MAX_WORKTREE_DIFF_BYTES, WorktreeError, WorktreeManager } from './worktreeManager';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
}

function initGitRepo(withCommit = true): string {
  const repo = makeTempDir('codehelm-wt-repo-');
  gitSync(repo, ['init']);
  gitSync(repo, ['config', 'user.name', 'Test User']);
  gitSync(repo, ['config', 'user.email', 'test@example.com']);
  gitSync(repo, ['config', 'core.autocrlf', 'false']);
  if (withCommit) {
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export const value = 1;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'keep.txt'), 'line1\nline2\n', 'utf8');
    gitSync(repo, ['add', '.']);
    gitSync(repo, ['commit', '-m', 'init']);
  }
  return repo;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      // diffsonar-ignore: 临时目录清理失败不影响测试断言
      void err;
    }
  }
});

describe('WorktreeManager：canonical 路径对 Windows 8.3 短名的容忍', () => {
  it('workspaceRoot 传 8.3 短名时仍识别为仓库根（CI 的 RUNNER~1 形态）', async () => {
    const repo = initGitRepo();
    // GitHub windows-latest 的 os.tmpdir() 是 `C:\Users\RUNNER~1\AppData\Local\Temp`，
    // 与 `git rev-parse --show-toplevel` 返回的长名不是同一个字符串。
    let shortRoot = repo;
    if (process.platform === 'win32') {
      // 用 PowerShell 取短名：cmd 的 `for %~sI` 经 Node 参数转义后会被 cmd 自己重新分词，路径会被拆坏。
      try {
        const out = execFileSync(
          'powershell',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `(New-Object -ComObject Scripting.FileSystemObject).ShortPath('${repo}', 0)`,
          ],
          { encoding: 'utf8', windowsHide: true },
        );
        const candidate = out.trim();
        if (candidate.length > 0) shortRoot = candidate;
      } catch {
        // 拿不到短名就退回长名：此时本用例退化为「长名也能通过」，不误报
      }
    }

    const mgr = new WorktreeManager({ workspaceRoot: shortRoot });
    const wt = await mgr.createForSession('sess_short_01');
    expect(wt.status).toBe('active');
    expect(fs.existsSync(path.join(wt.path, 'app.ts'))).toBe(true);
  }, 20_000);
});

describe('WorktreeManager：创建、隔离与前置 fail-closed 守卫', () => {
  it('基于 HEAD 创建独立工作树与临时分支，修改工作树时主工作区零变化', async () => {
    const repo = initGitRepo();
    const mgr = new WorktreeManager({ workspaceRoot: repo });

    const wt = await mgr.createForSession('sess_wt_01');
    expect(wt.status).toBe('active');
    expect(wt.branch).toBe('codehelm/wt-sess_wt_01');
    expect(fs.existsSync(path.join(wt.path, 'app.ts'))).toBe(true);

    // 修改工作树内文件并新增未跟踪文件
    fs.writeFileSync(path.join(wt.path, 'app.ts'), 'export const value = 2;\n', 'utf8');
    fs.writeFileSync(path.join(wt.path, 'added.ts'), 'export const added = true;\n', 'utf8');

    // 主工作区保持原样且 git status 干净（.codehelm 已有自守 .gitignore）
    expect(fs.readFileSync(path.join(repo, 'app.ts'), 'utf8')).toBe('export const value = 1;\n');
    expect(fs.existsSync(path.join(repo, 'added.ts'))).toBe(false);
    expect(gitSync(repo, ['status', '--porcelain']).trim()).toBe('');
  }, 20_000);

  it('非 Git 目录、空仓库、非仓库根、多根、收紧 allowedDirs 与非法 sessionId 全部 fail-closed 拒绝', async () => {
    const plainDir = makeTempDir('codehelm-wt-plain-');
    await expect(
      new WorktreeManager({ workspaceRoot: plainDir }).createForSession('sess_plain'),
    ).rejects.toMatchObject({ code: ERROR_CODES.InvalidParams });
    expect(fs.existsSync(path.join(plainDir, '.codehelm', 'worktrees', 'sess_plain'))).toBe(false);

    const emptyRepo = initGitRepo(false);
    await expect(
      new WorktreeManager({ workspaceRoot: emptyRepo }).createForSession('sess_empty'),
    ).rejects.toMatchObject({ code: ERROR_CODES.InvalidParams });

    const repo = initGitRepo();
    const subDir = path.join(repo, 'packages', 'sub');
    fs.mkdirSync(subDir, { recursive: true });
    await expect(
      new WorktreeManager({ workspaceRoot: subDir }).createForSession('sess_sub'),
    ).rejects.toMatchObject({ code: ERROR_CODES.InvalidParams });

    await expect(
      new WorktreeManager({
        workspaceRoot: repo,
        workspaceRoots: [repo, plainDir],
      }).createForSession('sess_multi'),
    ).rejects.toMatchObject({ code: ERROR_CODES.InvalidParams });

    await expect(
      new WorktreeManager({ workspaceRoot: repo }).createForSession('sess_restricted', {
        allowedDirs: [subDir],
      }),
    ).rejects.toMatchObject({ code: ERROR_CODES.PathOutsideWorkspace });

    // 恶意 sessionId（目录穿越 / 命令选项注入）直接拒绝
    for (const badId of ['../escape', 'foo/bar', '--force', 'bad id;rm', '']) {
      await expect(
        new WorktreeManager({ workspaceRoot: repo }).createForSession(badId),
      ).rejects.toBeInstanceOf(WorktreeError);
    }
  }, 20_000);

  it('并发活跃工作树达到上限后拒绝新增', async () => {
    const repo = initGitRepo();
    const mgr = new WorktreeManager({ workspaceRoot: repo, maxActiveWorktrees: 2 });
    await mgr.createForSession('sess_cap_1');
    await mgr.createForSession('sess_cap_2');
    await expect(mgr.createForSession('sess_cap_3')).rejects.toMatchObject({
      code: ERROR_CODES.Busy,
    });
  }, 20_000);
});

describe('WorktreeManager：diff、安全合并、冲突回退与孤儿恢复', () => {
  it('diffSession 准确统计修改与未跟踪文件，并在超 128KB 时安全截断', async () => {
    const repo = initGitRepo();
    const mgr = new WorktreeManager({ workspaceRoot: repo });
    const wt = await mgr.createForSession('sess_diff');

    fs.writeFileSync(path.join(wt.path, 'app.ts'), 'export const value = 99;\n', 'utf8');
    fs.writeFileSync(
      path.join(wt.path, 'big.txt'),
      'X'.repeat(MAX_WORKTREE_DIFF_BYTES + 2048),
      'utf8',
    );

    const diff = await mgr.diffSession('sess_diff');
    expect(diff.branch).toBe('codehelm/wt-sess_diff');
    expect(diff.files.map((f) => [f.path, f.status])).toEqual([
      ['app.ts', 'modified'],
      ['big.txt', 'untracked'],
    ]);
    expect(diff.totalAdditions).toBeGreaterThanOrEqual(2);
    expect(diff.truncated).toBe(true);
    expect(diff.diff).toContain('app.ts');
  }, 20_000);

  it('主工作区存在编辑器脏文件或未提交 Git 改动时拒绝合并，原样保留工作树', async () => {
    const repo = initGitRepo();
    const mgr = new WorktreeManager({ workspaceRoot: repo });
    const wt = await mgr.createForSession('sess_dirty_guard');
    fs.writeFileSync(path.join(wt.path, 'app.ts'), 'export const value = 10;\n', 'utf8');

    const blockedEditor = await mgr.mergeSession('sess_dirty_guard', {
      dirtyPrimaryFiles: [path.join(repo, 'app.ts')],
    });
    expect(blockedEditor.ok).toBe(false);
    expect(blockedEditor.dirtyFiles).toHaveLength(1);
    expect(fs.existsSync(wt.path)).toBe(true);

    // 主工作区写入未提交修改
    fs.writeFileSync(path.join(repo, 'keep.txt'), 'user uncommitted\n', 'utf8');
    const blockedGit = await mgr.mergeSession('sess_dirty_guard');
    expect(blockedGit.ok).toBe(false);
    expect(blockedGit.dirtyFiles).toContain('keep.txt');
    expect(fs.readFileSync(path.join(repo, 'app.ts'), 'utf8')).toBe('export const value = 1;\n');
  }, 20_000);

  it('无冲突时支持 squash 策略回流主工作区并清理临时目录和分支', async () => {
    const repo = initGitRepo();
    const mgr = new WorktreeManager({ workspaceRoot: repo });

    const wt = await mgr.createForSession('sess_squash');
    fs.writeFileSync(path.join(wt.path, 'app.ts'), 'export const value = 2;\n', 'utf8');
    fs.writeFileSync(path.join(wt.path, 'feat.ts'), 'export const feat = 1;\n', 'utf8');

    const res = await mgr.mergeSession('sess_squash');
    expect(res.ok).toBe(true);
    expect(res.strategy).toBe('squash');
    expect(res.cleanedUp).toBe(true);
    expect(res.mergedFiles.sort()).toEqual(['app.ts', 'feat.ts']);
    expect(fs.readFileSync(path.join(repo, 'app.ts'), 'utf8').replace(/\r\n/g, '\n')).toBe(
      'export const value = 2;\n',
    );
    expect(fs.existsSync(wt.path)).toBe(false);
    expect(gitSync(repo, ['branch', '--list', wt.branch]).trim()).toBe('');
  }, 30_000);

  it('无冲突时支持 merge (--no-ff) 策略回流主工作区并清理临时目录和分支', async () => {
    const repo = initGitRepo();
    const mgr = new WorktreeManager({ workspaceRoot: repo });

    const wt = await mgr.createForSession('sess_merge_ff');
    fs.writeFileSync(path.join(wt.path, 'keep.txt'), 'line1\nline2\nline3\n', 'utf8');

    const res = await mgr.mergeSession('sess_merge_ff', { strategy: 'merge' });
    expect(res.ok).toBe(true);
    expect(res.strategy).toBe('merge');
    expect(res.commitSha).toBeTruthy();
    expect(res.cleanedUp).toBe(true);
    expect(fs.readFileSync(path.join(repo, 'keep.txt'), 'utf8').replace(/\r\n/g, '\n')).toBe(
      'line1\nline2\nline3\n',
    );
    expect(fs.existsSync(wt.path)).toBe(false);
    expect(gitSync(repo, ['branch', '--list', wt.branch]).trim()).toBe('');
    expect(gitSync(repo, ['status', '--porcelain']).trim()).toBe('');
  }, 30_000);

  it('三方冲突时原子中止回退主工作区、保持主仓库干净，并保留 worktree 为 conflict 状态', async () => {
    const repo = initGitRepo();
    const mgr = new WorktreeManager({ workspaceRoot: repo });
    const wt = await mgr.createForSession('sess_conflict');

    // 两侧修改同一行制造必冲突
    fs.writeFileSync(path.join(wt.path, 'app.ts'), 'export const value = "worktree";\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export const value = "main";\n', 'utf8');
    gitSync(repo, ['add', 'app.ts']);
    gitSync(repo, ['commit', '-m', 'main diverges']);

    const res = await mgr.mergeSession('sess_conflict', { strategy: 'squash' });
    expect(res.ok).toBe(false);
    expect(res.conflictFiles).toContain('app.ts');
    expect(res.cleanedUp).toBe(false);

    // 主工作区必须 100% 原子恢复干净且仍为 main 的内容
    expect(gitSync(repo, ['status', '--porcelain']).trim()).toBe('');
    expect(fs.readFileSync(path.join(repo, 'app.ts'), 'utf8').replace(/\r\n/g, '\n')).toBe(
      'export const value = "main";\n',
    );
    // 工作树与改动 100% 保留且状态记为 conflict
    expect(mgr.get('sess_conflict')?.status).toBe('conflict');
    expect(fs.readFileSync(path.join(wt.path, 'app.ts'), 'utf8').replace(/\r\n/g, '\n')).toBe(
      'export const value = "worktree";\n',
    );
  }, 20_000);

  it('模拟进程重启后 listWorktrees 准确识别 orphaned，且 discardSession 彻底无残留清理', async () => {
    const repo = initGitRepo();
    const mgr1 = new WorktreeManager({ workspaceRoot: repo });
    const wt = await mgr1.createForSession('sess_orphan');
    fs.writeFileSync(path.join(wt.path, 'draft.txt'), 'draft', 'utf8');

    // 模拟 Daemon 重启：新管理器在空活跃会话集合下对账
    const mgr2 = new WorktreeManager({ workspaceRoot: repo });
    const listed = await mgr2.listWorktrees(new Set());
    expect(listed).toHaveLength(1);
    expect(listed[0].sessionId).toBe('sess_orphan');
    expect(listed[0].status).toBe('orphaned');

    const discardRes = await mgr2.discardSession('sess_orphan');
    expect(discardRes.ok).toBe(true);
    expect(fs.existsSync(wt.path)).toBe(false);
    expect(gitSync(repo, ['branch', '--list', wt.branch]).trim()).toBe('');
    expect(await mgr2.listWorktrees(new Set())).toEqual([]);
  }, 20_000);
});

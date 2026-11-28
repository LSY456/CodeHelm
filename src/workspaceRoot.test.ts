/**
 * 工作区根解析（P0-2）验证。
 *
 * 要钉住的核心行为：**没有文件夹时明确返回"不可用 + 原因"，而不是猜一个根**。
 * 猜根的真实代价见模块头注释（Agent 的工作区会变成扩展宿主的 cwd）。
 */
import { describe, expect, it } from 'vitest';
import {
  NO_WORKSPACE_REASON,
  WorkspaceFolderLike,
  multiRootNoticeText,
  resolveWorkspaceRoot,
} from './workspaceRoot';

function folder(fsPath: string): WorkspaceFolderLike {
  return { uri: { fsPath } };
}

describe('resolveWorkspaceRoot：没有文件夹就不猜根', () => {
  it('workspaceFolders 为 undefined → 不可用，且原因是"请先打开文件夹"', () => {
    const r = resolveWorkspaceRoot(undefined);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('unreachable');
    expect(r.reason).toContain('打开文件夹');
    expect(r.reason).toBe(NO_WORKSPACE_REASON);
  });

  it('空数组（打开了空的窗口）同样不可用', () => {
    expect(resolveWorkspaceRoot([]).ok).toBe(false);
  });

  it('单个文件夹 → 取它作为根', () => {
    const r = resolveWorkspaceRoot([folder('/repo')]);
    expect(r).toEqual({ ok: true, root: '/repo', roots: ['/repo'], folderCount: 1 });
  });

  it('多根 → 取第一个，并如实报出总数（供调用方决定是否提示）', () => {
    const r = resolveWorkspaceRoot([folder('/a'), folder('/b')]);
    expect(r).toEqual({ ok: true, root: '/a', roots: ['/a', '/b'], folderCount: 2 });
  });

  it('root 恒等于 roots[0]（主根不另算，避免两处取下标不一致）', () => {
    const cases: WorkspaceFolderLike[][] = [
      [folder('/a')],
      [folder('/a'), folder('/b')],
      [folder('/a'), folder('/b'), folder('/c')],
    ];
    for (const folders of cases) {
      const r = resolveWorkspaceRoot(folders);
      if (!r.ok) throw new Error('应当可用');
      expect(r.root).toBe(r.roots[0]);
      expect(r.roots).toHaveLength(folders.length);
    }
  });

  it('返回值里不含任何"回落目录"的痕迹（旧实现会退到 process.cwd()）', () => {
    const r = resolveWorkspaceRoot(undefined);
    expect(r).not.toHaveProperty('root');
    expect(JSON.stringify(r)).not.toContain(process.cwd());
  });
});

/**
 * S3 之后多根不再"只作用于第一个文件夹"：读写放开到全部根，但 `.codehelm/`、快照、日志与
 * 命令初始目录仍锚主根。文案是用户唯一的解释来源，所以这几件事各钉一条 ——
 * 漏掉任何一句，用户都会往错的方向排查（以为要改权限、以为记录丢了）。
 */
describe('multiRootNoticeText：读写范围与落盘位置的差异要说清楚', () => {
  it('只有一个文件夹 → 没什么可提示的，返回 null', () => {
    expect(multiRootNoticeText('/repo', [])).toBeNull();
  });

  it('多根 → 把主根与每个其它根都列出来', () => {
    const text = multiRootNoticeText('/a', ['/b', '/c']);
    if (!text) throw new Error('多根时必须给出文案');
    expect(text).toContain('/a');
    expect(text).toContain('/b');
    expect(text).toContain('/c');
  });

  it('总数按「主根 + 其它」算（2 个其它 → 「全部 3 个文件夹」）', () => {
    const text = multiRootNoticeText('/a', ['/b', '/c']);
    expect(text).toContain('全部 3 个文件夹');
  });

  it('点明 .codehelm/ 与命令初始目录仍以主根为准，且找不到记录不是错误', () => {
    const text = multiRootNoticeText('/a', ['/b']);
    if (!text) throw new Error('多根时必须给出文案');
    expect(text).toContain('.codehelm/');
    expect(text).toContain('不是错误');
    expect(text).toContain('cd');
  });
});

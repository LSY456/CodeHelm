/**
 * 工作区根解析：**唯一入口**。
 *
 * 为什么这是 P0 级：此前没有 `workspaceFolders` 时会回落
 * `vscode.workspace.rootPath ?? process.cwd()`，于是"Agent 的工作区"变成**扩展宿主进程的 cwd**
 * （VS Code 安装目录或用户主目录）—— 端口文件、`.dsh/` 落盘、以及路径护栏的 root 全跟着跑偏，
 * 而用户完全不知道 Agent 在操作哪个目录。
 *
 * 猜一个根不如明确拒绝：没有打开文件夹就**不启动**，并说清"为什么不能用 + 怎么解决"。
 *
 * 多根工作区：`root` 取第一个文件夹（主根 —— `.dsh/` 落盘、相对路径锚点、命令初始 cwd 都以它为准），
 * `roots` 如实报出全部文件夹的 fsPath，供沙箱边界判定使用。读写范围是否真的放开到全部根由调用方
 * 决定，本函数只负责「我看到了哪些文件夹」，不替调用方做取舍。是否提示同样由调用方决定 ——
 * 措辞本身由 `multiRootNoticeText()` 提供，见下。
 */
export interface WorkspaceFolderLike {
  uri: { fsPath: string };
}

export type WorkspaceRootResolution =
  { ok: true; root: string; roots: string[]; folderCount: number } | { ok: false; reason: string };

/** 无文件夹时的统一文案：说清"为什么不能用"+"怎么解决" */
export const NO_WORKSPACE_REASON =
  '未打开文件夹（工作区）：Agent 需要读写工作区文件、执行命令，并在 .dsh/ 下落盘会话记录。' +
  '请先用「文件 → 打开文件夹」打开一个工作区，再使用 dsh。';

export function resolveWorkspaceRoot(
  folders: readonly WorkspaceFolderLike[] | undefined | null,
): WorkspaceRootResolution {
  if (!folders || folders.length === 0) {
    return { ok: false, reason: NO_WORKSPACE_REASON };
  }
  const roots = folders.map((f) => f.uri.fsPath);
  // `root` 恒等于 `roots[0]`，不另算一遍：两处各自取下标，迟早会出现
  // 「root 取第一个、roots 取全部」却被改成绩 `roots[1]` 的静默换根。
  return { ok: true, root: roots[0], roots, folderCount: folders.length };
}

/**
 * 多根工作区的提示文案；只有一个文件夹时返回 null（没什么可说的）。
 *
 * 为什么文案要收在这里而不是各调用点自己拼：它和工作区语义是一件事，和
 * `NO_WORKSPACE_REASON` 同源同文件，改口径时不会漏掉某个调用点；同时它是纯函数，
 * 单测能直接钉住措辞，不用起一个 vscode 宿主。
 *
 * 措辞上必须点明「会报路径越界」：否则用户在第二个文件夹里被拒时，看到的是"越权"，
 * 会往权限/安全配置的方向排查，而真实原因只是"dsh 只认一个根"。
 */
export function multiRootNoticeText(root: string, otherRoots: readonly string[]): string | null {
  if (otherRoots.length === 0) return null;
  return (
    `多根工作区：dsh 只作用于第一个文件夹 ${root}，其余 ${otherRoots.length} 个文件夹不在它的读写范围内：\n` +
    otherRoots.map((r) => `· ${r}`).join('\n') +
    '\n在那些文件夹里的文件上读写会报「路径越界」—— 那是范围限制，不是权限问题。需要 Agent 处理它们时，请单独打开那个文件夹。'
  );
}

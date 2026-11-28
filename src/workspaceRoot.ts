/**
 * 工作区根解析：**唯一入口**。
 *
 * 为什么这是 P0 级：此前没有 `workspaceFolders` 时会回落
 * `vscode.workspace.rootPath ?? process.cwd()`，于是"Agent 的工作区"变成**扩展宿主进程的 cwd**
 * （VS Code 安装目录或用户主目录）—— 端口文件、`.codehelm/` 落盘、以及路径护栏的 root 全跟着跑偏，
 * 而用户完全不知道 Agent 在操作哪个目录。
 *
 * 猜一个根不如明确拒绝：没有打开文件夹就**不启动**，并说清"为什么不能用 + 怎么解决"。
 *
 * 多根工作区：`root` 取第一个文件夹（主根 —— `.codehelm/` 落盘、相对路径锚点、命令初始 cwd 都以它为准），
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
  '未打开文件夹（工作区）：Agent 需要读写工作区文件、执行命令，并在 .codehelm/ 下落盘会话记录。' +
  '请先用「文件 → 打开文件夹」打开一个工作区，再使用 CodeHelm。';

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
 * 措辞必须同时讲清三件事，少一件都会让用户走弯路：
 * ① 读写范围是**全部**文件夹（此前是"只有第一个"，那句"请单独打开那个文件夹"已作废）；
 * ② `.codehelm/`、快照、日志仍只以主根为准 —— 在别的文件夹里 `ls .codehelm` 为空、找不到刚才的
 *    会话记录都不是 bug，而是"一次会话只有一份记录"的必然结果；
 * ③ 命令的初始目录也是主根，`bash_execute` 没有 cwd 参数，要换目录只能自己写 `cd`。
 */
export function multiRootNoticeText(root: string, otherRoots: readonly string[]): string | null {
  if (otherRoots.length === 0) return null;
  const allRoots = [root, ...otherRoots];
  return (
    `多根工作区：CodeHelm 可读写全部 ${allRoots.length} 个文件夹：\n` +
    allRoots.map((r) => `· ${r}`).join('\n') +
    `\n会话记录、快照与日志只落在主根的 .codehelm/ 下（${root}），在其它文件夹里找不到它们不是错误；` +
    '命令的初始目录也以主根为准，需要换目录时请在对话里直接写 cd。'
  );
}

/**
 * `.codehelm/` 目录的唯一创建入口（扩展宿主与 daemon 共用）。
 *
 * 为什么需要它：`.codehelm/` 里放的是 `history.json`（对话全文）、`trajectory/*.jsonl`（工具输入输出）、
 * `logs/daemon.log`、`trust.json` —— 全都含工作区代码片段与对话内容。这些文件若出现在用户仓库的
 * `git status` 里，轻则刷一屏未跟踪文件，重则被 `git add -A` 顺手提交进公司仓库。
 *
 * 对策：**首次创建 `.codehelm/` 时写一份自守的 `.gitignore`（`*`）**，让这个目录自我封闭。
 * 单点收在这里，两个进程走同一实现，不会出现"一边写了、另一边没写"。
 *
 * 另一半职责是**私有化**：`.codehelm/` 里是对话全文、工具输出与信任规则，只应属主可读。POSIX 上靠
 * `0700` / `0600` 文件模式；Windows 上没有文件模式（`mode` 只切只读位），必须直接改 DACL ——
 * 见 `hardenCodeHelmDirAcl`，两个平台在这里收口，调用点不必关心差别。
 *
 * 注意本仓库自己的 `.codehelm/` 已由仓库根 `.gitignore` 覆盖，与本模块互不影响。
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/** 会话记录目录名（工作区根下的隐藏目录） */
export const CODEHELM_DIR_NAME = '.codehelm';

/** 自守忽略文件内容：整个目录都不进版本库 */
export const CODEHELM_GITIGNORE_CONTENT =
  '# codehelm：本目录是会话记录（对话全文 / 工具轨迹 / 日志 / 信任规则），不应进入版本库。\n' +
  '# 本文件由插件自动生成，删掉它下次启动会重建。\n' +
  '*\n';

/** 工作区根 → `.codehelm` 目录路径（唯一来源，别在调用点自己拼）。 */
export function codehelmDirPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, CODEHELM_DIR_NAME);
}

/** 「管理员」与「本地系统」的 SID。用 SID 而不是名字：多语言 Windows 上名字是本地化的，SID 不是。 */
const ADMINISTRATORS_SID = 'S-1-5-32-544';
const SYSTEM_SID = 'S-1-5-18';

export type AclHardeningResult = 'done' | 'cached' | 'skipped' | 'failed';

/** 测试注入点：平台、用户名、执行器；缺省分别取 process.platform、环境变量、同步调 icacls。 */
export interface AclHardeningOptions {
  platform?: NodeJS.Platform;
  user?: string;
  run?: (file: string, args: readonly string[]) => void;
}

/** 本进程内已处理过的目录（小写绝对路径）。避免每次写文件都起一个 icacls 进程。 */
const aclHardenedDirs = new Set<string>();

/**
 * Windows：把 `.codehelm/` 的 DACL 收紧成「只有属主 + SYSTEM + Administrators」。
 *
 * 为什么需要：Windows 没有文件模式这回事 —— `fs.chmodSync(p, 0o600)` 只切只读位，碰不到 NTFS 的
 * DACL。实测（本机）把文件以 `mode: 0o600` 建出来，ACL 仍是父目录继承来的那几条（含其它用户组和
 * 一个陌生 SID），`fs.statSync().mode` 也仍是 0o666。也就是说"轨迹目录 0700、文件 0600"这句话在
 * Windows 上原本什么都没做 —— 不是校验失败，是根本没有这种机制。
 *
 * 保留 SYSTEM / Administrators 不算放水：它们在 Windows 上等价于 POSIX 的 root，而 root 本来就
 * 绕得过 0600；去掉只会让备份、杀软与管理员排障一起失效。
 *
 * 失败一律降级并只警告一次（组策略禁用 icacls、FAT/exFAT、不支持 ACL 的网络盘都会走到这里）：
 * 这是加固，不是主流程，不允许它挡住 Agent。
 */
export function hardenCodeHelmDirAcl(
  dir: string,
  opts: AclHardeningOptions = {},
): AclHardeningResult {
  // POSIX 上 0o700 是真的权限位，没有额外动作
  if ((opts.platform ?? process.platform) !== 'win32') return 'skipped';

  // Windows 路径大小写不敏感：同一目录不能因为大小写不同被处理两次
  const key = path.resolve(dir).toLowerCase();
  if (aclHardenedDirs.has(key)) return 'cached';

  const user = opts.user ?? currentUserName();
  if (!user) {
    aclHardenedDirs.add(key);
    console.warn(
      '[codehelm] 取不到当前用户名，跳过 .codehelm 访问控制收紧：同机其他用户可能仍能读取。',
    );
    return 'skipped';
  }

  const run = opts.run ?? runIcacls;
  try {
    run('icacls', buildAclArgs(dir, user));
    aclHardenedDirs.add(key);
    return 'done';
  } catch (e) {
    // 失败也记为已处理：企业环境里 icacls 可能被组策略拦掉，每次写文件刷一行警告没有意义
    aclHardenedDirs.add(key);
    console.warn(
      `[codehelm] 收紧 ${CODEHELM_DIR_NAME} 访问控制失败（同机其他用户可能仍能读取）：` +
        (e instanceof Error ? e.message : String(e)),
    );
    return 'failed';
  }
}

/** 当前用户写成 `域\用户名`；取不到域时只有名字，icacls 也认。 */
function currentUserName(): string | undefined {
  const name = process.env.USERNAME;
  if (!name) return undefined;
  const domain = process.env.USERDOMAIN;
  return domain ? `${domain}\\${name}` : name;
}

/** 丢弃输出：icacls 的提示是本地化的，没必要解析，只看退出码（非 0 时 execFileSync 抛错）。 */
function runIcacls(file: string, args: readonly string[]): void {
  execFileSync(file, args, { stdio: 'ignore', windowsHide: true, timeout: 5000 });
}

/**
 * 组装 icacls 参数。
 *
 * 刻意**不带 `/T`**：实测（Windows 11 / Node 22）加上 `/T` 后，既有子文件的 ACE 会被清空 ——
 * `(OI)(CI)` 只作用于子项、不作用于对象自身，于是那些文件之后连属主自己读都是 EPERM。
 * 不带 `/T` 时 NTFS 会把新的可继承 ACE 传播给未阻断继承的子项：既保住可读性，又完成收紧。
 */
function buildAclArgs(dir: string, user: string): string[] {
  return [
    dir,
    '/inheritance:r',
    '/grant:r',
    `${user}:F`,
    '/grant:r',
    `${user}:(OI)(CI)F`,
    '/grant:r',
    `*${ADMINISTRATORS_SID}:(OI)(CI)F`,
    '/grant:r',
    `*${SYSTEM_SID}:(OI)(CI)F`,
  ];
}

/**
 * 确保目录存在；**它确实是 `.codehelm`** 时再补上自守 `.gitignore` 与私有化访问控制。
 *
 * 只对名为 `.codehelm` 的目录写忽略文件 / 改 ACL：本函数同时被"建 `history.json` 所在目录"这类调用复用
 * （测试与降级路径里可能是任意临时目录），给那种目录塞 `.gitignore`、动它的 ACL 都是越界行为。
 * 已存在的 `.gitignore` 一律不覆盖 —— 用户可能自己加过规则。
 *
 * 失败静默：`.codehelm/` 是审计 / 历史用的旁路目录，它不可写不应影响 Agent 主流程。
 */
export function ensureCodeHelmDir(dir: string): string {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (path.basename(dir) !== CODEHELM_DIR_NAME) return dir;
    // 先收紧 ACL 再写 .gitignore：随后创建的文件直接继承受限 ACE，
    // 不必依赖"改了父目录、再让 Windows 把继承关系传播下去"这一步。
    hardenCodeHelmDirAcl(dir);
    const ignore = path.join(dir, '.gitignore');
    if (!fs.existsSync(ignore)) {
      fs.writeFileSync(ignore, CODEHELM_GITIGNORE_CONTENT, { encoding: 'utf8', mode: 0o600 });
    }
  } catch {
    /* 非关键路径：忽略 */
  }
  return dir;
}

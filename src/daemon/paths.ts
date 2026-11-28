/**
 * 路径护栏（P1.3 / 企业级加固）。
 *
 * 原则：不信任 "词法" 路径 —— path.resolve 只折叠 `..`，但**不解析符号链接/目录联结**。
 * 工作区内的 symlink / Windows junction 可以指向工作区外，词法比对会误判放行，
 * 随后 readFile/writeFile 会跟随链接读写工作区外文件（路径穿越）。
 *
 * 因此本模块一律以 `fs.realpathSync`（canonicalize）作为最终裁判：
 *  - 已存在目标：realpath 完整解析（含父级 symlink/junction、Windows 8.3 短名）
 *  - 尚不存在的写入目标：从最近存在的祖先 realpath 后拼接剩余段
 * 并显式拒绝 NUL 字符、Windows 备用数据流（ADS，`file.txt:stream`）与保留设备名（`CON`/`NUL`/`COM1`…）。
 * ADS 判定按「冒号只允许出现在盘符之后」来做，因此 UNC 路径（`\\server\share\...`）
 * 与长路径写法（`\\?\...`）同样受约束 —— 旧写法以「路径必以盘符开头」为前提，
 * 在这两种形态下会整条跳过检查。
 */
import * as fs from 'fs';
import * as path from 'path';

/** 路径校验失败（携带协议错误码 -32012）。 */
export class PathError extends Error {
  code = -32012;
}

/** 归一化：绝对化 + 平台相关大小写处理（Windows 忽略大小写）。 */
function normalize(p: string): string {
  let resolved = path.resolve(p);
  if (process.platform === 'win32') {
    resolved = resolved.toLowerCase();
  }
  return resolved;
}

/**
 * 归一化为**可用作 Map 键**的路径（绝对化 + Windows 忽略大小写）。
 *
 * P0-1 脏文档覆盖层需要把「客户端给的 fsPath」与「护栏解析出的 canonical 路径」对上，
 * 两边大小写/分隔符写法可能不同；统一过此函数后比较才不会漏配。
 * 注意：只对**已 canonical 化**的路径使用，本函数不再解析符号链接。
 */
export function pathKey(p: string): string {
  return normalize(p);
}

/** 词法判断 target 是否位于 root 内（含 root 自身）。仅作廉价预检，不防符号链接。 */
export function isPathInside(root: string, target: string): boolean {
  const r = normalize(root);
  const t = normalize(target);
  if (t === r) return true;
  return t.startsWith(r + path.sep);
}

/** 对已存在路径做 canonicalize；解析失败抛 PathError。 */
export function canonicalize(p: string): string {
  try {
    return fs.realpathSync(path.resolve(p));
  } catch (e) {
    throw new PathError(`无法解析路径: ${p}（${e instanceof Error ? e.message : String(e)}）`);
  }
}

/**
 * 判断 Windows 路径里是否出现了「不该有的冒号」—— 即备用数据流（ADS，`file.txt:stream`）。
 *
 * 旧写法是「第一个冒号位于 index 1，且它不是最后一个冒号」，隐含前提是
 * 「所有 Windows 绝对路径都以盘符开头」。这个前提不成立：
 * UNC 路径（`\\localhost\c$\repo\a.txt:hidden`）和设备/长路径写法（`\\?\`、`\\.\`）
 * 都不带盘符，第一个冒号落在 index 1 之外，于是整条检查被静默跳过 ——
 * `fs.existsSync` / `readFile` 会照常跟随那个数据流。
 *
 * 判定规则只有一句：Windows 上冒号唯一合法的位置就是盘符之后那一个（`C:\`）。
 * 剥掉命名空间前缀后，合法写法至多一个冒号，且必须紧跟单个字母与分隔符。
 *
 * 本函数刻意不看 `process.platform`：纯字符串判定，单测在 Linux 上也能覆盖
 * Windows 分支，不必把这条安全规则交给「CI 里恰好有个 Windows job」来保证。
 * 它也不做任何文件系统访问 —— ADS 判定必须发生在 `existsSync` 之前。
 */
export function hasWindowsAds(abs: string): boolean {
  let body = abs;
  // `\\?\` 与 `\\.\` 是命名空间前缀，`\\?\C:\a.txt` 里的冒号仍然属于盘符。
  // 剥掉前缀再判，免得把合法的长路径写法一并拒掉（那是既有能力，不该被这次修复打掉）。
  if (body.startsWith('\\\\?\\') || body.startsWith('\\\\.\\')) {
    body = body.slice(4);
  }

  let colonCount = 0;
  for (const ch of body) {
    if (ch === ':') colonCount += 1;
  }
  if (colonCount === 0) return false;

  // 盘符形态只认 `C:\` / `C:/`。`C:foo` 是「盘符相对路径」，本就不该当绝对路径用，一并拒掉；
  // UNC 路径（`\\server\share`）不带盘符，走到这里就说明它含冒号 —— 那只能是 ADS。
  const hasDriveLetter = /^[a-zA-Z]:[\\/]/.test(body);
  if (!hasDriveLetter) return true;
  return colonCount > 1;
}

/**
 * Windows 保留设备名（**裸名**，不带扩展名）。
 *
 * 这些名字在 Win32 层指向设备而不是文件：`CON` 是控制台、`NUL` 是黑洞、
 * `PRN` 是打印机、`COM1`/`LPT1` 是串口/并口，`CONIN$`/`CONOUT$` 是控制台的输入输出句柄。
 *
 * 本机实测（Windows 11 + Node 22）三件事，决定了这条护栏到底在防什么：
 *  ① **Node 的 fs 能创建同名字面文件**：libuv 给路径加了 `\\?\` 命名空间前缀，设备名解析
 *     被整体绕过（同一机制下 `a.` 也是按字面名建出来的，而 Win32 本会吃掉尾点）。
 *  ② **但常规 Win32 工具删不掉它**：`cmd /c del CON` 报「文件名、目录名或卷标语法不正确」，
 *     PowerShell `Remove-Item -LiteralPath CON` 同样失败，explorer 里也看不到。
 *     于是工作区里会多一个用户几乎无法清理的幽灵文件 —— **这才是真实危害**。
 *  ③ 读取**不会挂起**（不存在的 `CON` 直接 ENOENT），写入也**不会**被黑洞吞掉
 *     （`nul.txt` 实测是普通文件，内容能原样回读）。报告里说的「挂起 / 静默丢弃」
 *     在 Node 这一层复现不出来，`type CON` 那种阻塞只发生在 shell 层（`bash_execute`）。
 *
 * **只认裸名**：`con.txt` / `nul.log` 这类带扩展名的写法实测是普通文件（Node 与 cmd
 * 都能建、能读、能删），拦下来纯属误伤，因此正则里没有 `(\..*)?`。
 */
const DOS_DEVICE_NAME = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9]|LPT[1-9])$/i;

/**
 * 判断路径的**任意一层**是否是 Windows 保留设备名（见上面 `DOS_DEVICE_NAME` 的实测说明）。
 *
 * 目录层也要判：`D:\proj\aux\a.txt` 里的 `aux` 本身仍是设备名，指向它下面的文件没有意义。
 *
 * 与 `hasWindowsAds` 同一套约定：纯字符串判定、不看 `process.platform`、不做任何 fs 访问 ——
 * 判定必须发生在 `existsSync` 之前，否则「这个名字存不存在」本身就成了可探测的信号。
 */
export function hasWindowsDosDevice(abs: string): boolean {
  for (const segment of abs.split(/[\\/]/)) {
    // Win32 会吃掉文件名尾部的点与空格：`CON.`、`CON ` 与 `CON` 是同一个设备
    const name = segment.replace(/[. ]+$/, '');
    if (name && DOS_DEVICE_NAME.test(name)) return true;
  }
  return false;
}

/** 拒绝非法/可疑路径形态（NUL、Windows ADS、DOS 保留设备名）。 */
function rejectSuspicious(abs: string): void {
  if (abs.includes('\0')) {
    throw new PathError('路径包含非法字符（NUL）');
  }
  // 只在 Windows 上判冒号：POSIX 的文件名合法地含冒号（`notes:draft.md`），
  // 在那里拦下来属于误伤，而 ADS 本身是 NTFS 的概念。
  if (process.platform === 'win32' && hasWindowsAds(abs)) {
    throw new PathError('路径包含非法冒号或 Windows 备用数据流（ADS），已拒绝');
  }
  // 同理，`CON` / `nul` / `com1` 在 POSIX 上是完全正常的地名式文件名（`/repo/con/a.txt`）。
  if (process.platform === 'win32' && hasWindowsDosDevice(abs)) {
    throw new PathError(
      '路径包含 Windows 保留设备名（CON / PRN / AUX / NUL / COM1-9 / LPT1-9 / CONIN$ / CONOUT$），已拒绝',
    );
  }
}

/**
 * 对读取或写入目标做 canonical 解析：
 *  - 已存在：realpath 完整解析
 *  - 不存在（写入新文件）：解析最近存在的祖先目录后拼接剩余段
 */
export function canonicalizeTarget(target: string): string {
  const abs = path.resolve(target);
  rejectSuspicious(abs);
  if (fs.existsSync(abs)) {
    return canonicalize(abs);
  }
  let prefix = abs;
  let suffix = '';
  while (!fs.existsSync(prefix)) {
    const parent = path.dirname(prefix);
    if (parent === prefix) break; // 已到文件系统根
    suffix = suffix ? path.join(path.basename(prefix), suffix) : path.basename(prefix);
    prefix = parent;
  }
  const canon = canonicalize(prefix);
  return suffix ? path.join(canon, suffix) : canon;
}

/**
 * 校验 target 位于 root 内（canonical 判定），返回解析后的规范绝对路径；
 * 越界抛 PathError(-32012)。
 *
 * **相对路径按 `root` 解析，而不是 daemon 进程的 cwd。**
 * 模型天然会写 `.`、`src/daemon` 这类工作区相对路径（实测会话的第一个工具调用就是
 * `list_dir {"path":"."}`），而 daemon 的 cwd 未必等于工作区根 —— 按 cwd 解析会把它判成
 * "路径越界"，逼模型改用需要审批的 `bash_execute`（ls / dir）去列目录。
 * 实测两个真实会话的 8 轮工具预算全耗在"先把目录列出来"上，最后没有轮次留给结论，
 * 会话以 `completed` 静默收场（用户看到的就是「agent 没有返回任何信息」）。
 * 安全性不受影响：解析结果仍要过 canonicalize + 越界判定，符号链接/`..` 逃逸依旧被拒。
 */
export function assertPathInside(root: string, target: string): string {
  const rootCanon = canonicalize(root);
  const abs = path.isAbsolute(target) ? target : path.resolve(root, target);
  const targetCanon = canonicalizeTarget(abs);
  if (!isPathInside(rootCanon, targetCanon)) {
    // 补一句范围说明：多根工作区里"在第二个文件夹下"是最常见的误判来源，而 daemon
    // 只知道自己那一个 root、无从判断。与其让用户对着"越界"往权限方向排查，
    // 不如直接把"CodeHelm 只认一个文件夹"这个事实写进错误本身（对模型也同样有用：
    // 它不会再反复换写法重试同一个路径）。
    throw new PathError(
      `路径越界：${target} 不在工作区 ${root} 内（CodeHelm 每次只作用于一个文件夹）`,
    );
  }
  return targetCanon;
}

/**
 * 单值根或根列表。
 *
 * 为什么不统一成「永远传数组」：调用点里有 2 处（`allowedDirs` 收窄）与根的个数无关，
 * 它们是在已判定的边界内再收窄，硬套数组只会凭空多一层循环。单值仍走 `assertPathInside`，
 * 语义与改动前逐字节一致。
 */
export type RootSpec = string | readonly string[];

/**
 * 取 `RootSpec` 的主根：单值就是它本身，数组取第一个。
 *
 * 「默认目录」必须收敛到这里：`list_dir` 不给 path、`grep` / `glob` 不给 dir 时，
 * 落到哪个根会直接决定模型看到什么。落在「某个根」上等于让同一条指令在不同窗口里
 * 列出不同目录，而这种差异在结果里完全看不出来。
 *
 * 空数组返回空串：此时任何路径都无法通过 `assertPathInsideAny`，由它报「根列表为空」，
 * 这里不另造一种错误。
 */
export function primaryRoot(spec: RootSpec): string {
  return typeof spec === 'string' ? spec : (spec[0] ?? '');
}

/** 多根越界文案：列出全部根，避免"只报第一个"被读成"其它根根本没被考虑"。 */
function outsideAnyMessage(roots: readonly string[], target: string): string {
  return (
    `路径越界：${target} 不属于任何工作区文件夹（共 ${roots.length} 个）：\n` +
    roots.map((r) => `· ${r}`).join('\n') +
    '\n这些文件夹都在读写范围内，越界说明目标不在其中任何一个 —— 这不是权限问题。'
  );
}

/**
 * 多根版护栏：target 落在**任一**根内即放行，返回解析结果与命中的根。
 *
 * 单根直接委派给 `assertPathInside`，而不是把同一段判定抄一遍：多根最终会覆盖几乎所有
 * 读写通路，「单根分支稍有漂移」的代价是全部通路一起漂移，而单测只会盯着一个函数。
 *
 * 相对路径一律按 `roots[0]`（主根）解析，不猜"最像的那个"：猜错时同一条 prompt 在不同
 * 机器上会落到不同的根，而这种差异在界面上完全看不出来。
 *
 * 返回的 `root` 是**调用方声明的写法**，不是 realpath 之后的形式 —— 它会进错误文案和
 * cwd，而 Windows 上 realpath 可能带 UNC 前缀，给用户看很难认。
 */
export function assertPathInsideAny(
  roots: readonly string[],
  target: string,
): { resolved: string; root: string } {
  const primary = roots[0];
  // 空列表没有任何边界可比，宁可拒绝也不放行
  if (!primary) {
    throw new PathError(`路径越界：${target} 不在任何工作区内（工作区根列表为空）`);
  }
  if (roots.length === 1) {
    return { resolved: assertPathInside(primary, target), root: primary };
  }

  // 先把每个根 canonical 化：符号链接、Windows 8.3 短名都可能导致两个不同写法指向同一个根。
  // 解析不了的根（启动后被删除、权限变化）单独跳过，不让一个坏根把其余根一起判死。
  const parsed: Array<{ declared: string; canon: string }> = [];
  for (const root of roots) {
    try {
      parsed.push({ declared: root, canon: canonicalize(root) });
    } catch {
      continue;
    }
  }
  if (parsed.length === 0) {
    throw new PathError(
      `路径越界：${target} 不在任何工作区内（${roots.length} 个工作区根均无法解析）`,
    );
  }

  const abs = path.isAbsolute(target) ? target : path.resolve(primary, target);
  const targetCanon = canonicalizeTarget(abs);

  for (const item of parsed) {
    if (isPathInside(item.canon, targetCanon)) {
      return { resolved: targetCanon, root: item.declared };
    }
  }

  throw new PathError(outsideAnyMessage(roots, target));
}

/**
 * 真实工具沙箱（P3.3 / 企业级加固）。
 *
 * 只读文件导航（list/read）与受护栏的写入，以及受策略门控的高危命令执行。
 * 路径操作一律以 canonical 护栏（assertPathInside：realpath 解析，防符号链接/联结逃逸）
 * 做 "工作区 ∩ allowedDirs" 校验，越界抛 PathError（-32012）。
 *
 * 命令执行采用"默认拒绝"策略：无论如何配置，都会并集内置高危拒绝规则
 * （DEFAULT_DENY_PATTERNS），再叠加调用方显式 deny/allow 规则；实际执行通过可注入
 * runner 完成，默认走 child_process（daemon 运行期，windowsHide + maxBuffer 受限）。
 */
import * as fs from 'fs';
import * as path from 'path';
import { StringDecoder } from 'string_decoder';
import {
  assertPathInside,
  assertPathInsideAny,
  isPathInside,
  PathError,
  primaryRoot,
} from './paths';
import type { RootSpec } from './paths';
import { CommandSandbox, ProcessSandbox, SandboxedCommand } from './sandbox';
import { isCompoundCommand, programOf } from './trust';

export { PathError };

/**
 * 将 target 解析为 canonical 绝对路径并校验其位于工作区（且若声明则位于 allowedDirs）内。
 * 返回解析后的规范绝对路径（已解析符号链接/联结）；越界抛 PathError。
 */
export function resolveTarget(root: RootSpec, allowedDirs: string[], target: string): string {
  if (!target || typeof target !== 'string') {
    throw new Error('缺少目标路径');
  }
  // 单值保持 assertPathInside 的原始语义（含错误文案），数组走多根判定。
  // 调用方传哪一种由它自己决定，这里不猜。
  const resolved =
    typeof root === 'string'
      ? assertPathInside(root, target)
      : assertPathInsideAny(root, target).resolved;
  if (allowedDirs.length > 0) {
    const insideAny = allowedDirs.some((d) => {
      try {
        assertPathInside(d, resolved);
        return true;
      } catch {
        return false;
      }
    });
    if (!insideAny) {
      throw new PathError(`路径越界：${target} 不在 allowedDirs 内`);
    }
  }
  return resolved;
}

export interface ListResult {
  names: string[];
}

export function listDirectory(root: RootSpec, allowedDirs: string[], dirPath?: string): ListResult {
  const resolved = resolveTarget(root, allowedDirs, dirPath || primaryRoot(root));
  const entries = fs.readdirSync(resolved, { withFileTypes: true });
  return {
    names: entries.map((e) => (e.isDirectory() ? e.name + '/' : e.name)).sort(),
  };
}

export interface ReadTextResult {
  content: string;
  truncated: boolean;
}

export interface TextReadResult {
  content: string;
  /** 内容是否因超过上限被截断（即本次只看到文件的前一段） */
  truncated: boolean;
  /** 文件真实大小（字节），截断前的大小 */
  size: number;
}

/**
 * 按字节上限读取文本文件：只读前 `maxBytes` 个字节，**不把整个文件读进内存**。
 *
 * 为什么不能用 `fs.readFileSync` 再截断：那是先整份读进 V8 堆、再丢掉超出的部分。
 * 工作区里存在几百 MB 的日志 / SQL 备份 / 模型权重时，一次 `file.read` 就足以把 daemon
 * 打到 OOM（整份读入 → 解码成超长字符串 → 再切掉 99%）。
 *
 * 三个关键点：
 * 1. `truncated` 必须按**文件大小**判定 —— 截断后的字符串永远不超过上限，拿它的长度去比
 *    会恒为假，于是"读了一半"被当成"读完了"。
 * 2. 末尾可能切在多字节字符中间，用 `StringDecoder` 丢掉那半个字符，避免输出里出现替换符。
 * 3. 读必须是循环的：`readSync` 允许短读（被信号打断、网络盘），不能假定一次读满。
 */
export function readTextCapped(file: string, maxBytes: number): TextReadResult {
  const cap = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0;
  const st = fs.statSync(file);
  if (!st.isFile()) throw new Error(`${file} 不是普通文件`);
  const size = st.size;
  const want = Math.min(size, cap);
  if (want === 0) return { content: '', truncated: size > 0, size };

  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(want);
    let filled = 0;
    while (filled < want) {
      const n = fs.readSync(fd, buf, filled, want - filled, filled);
      if (n <= 0) break; // 文件在读的过程中被截短，按已读到的部分返回
      filled += n;
    }
    // 末尾不完整的多字节字符会被 StringDecoder 留在内部状态里丢弃，不出替换符
    const content = new StringDecoder('utf8').write(buf.subarray(0, filled));
    return { content, truncated: filled < size, size };
  } finally {
    fs.closeSync(fd);
  }
}

export function readTextFile(
  root: RootSpec,
  allowedDirs: string[],
  filePath: string,
  maxBytes = 200 * 1024,
): ReadTextResult {
  const resolved = resolveTarget(root, allowedDirs, filePath);
  const read = readTextCapped(resolved, maxBytes);
  return { content: read.content, truncated: read.truncated };
}

export interface FileRangeResult {
  /** 带行号的行内容（`行号| 内容`） */
  content: string;
  /** 实际返回的起始行（1-based） */
  startLine: number;
  /** 实际返回的结束行（1-based 含） */
  endLine: number;
  /** 文件总行数 */
  totalLines: number;
}

/** 单次范围读取的默认最大行数。 */
const DEFAULT_RANGE_LINES = 200;

/** 将 1-based 行号钳制到 [1, totalLines]；非有限值或小于 1 回退 1。 */
function clampLine(n: number, totalLines: number): number {
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(Math.floor(n), totalLines);
}

/**
 * 对**已拆好的行数组**做行号范围切片（1-based 含），返回带行号的内容。
 *
 * 范围读取的唯一实现：`readFileRange`（磁盘直读）与 realAgent 的「脏文档优先」通路
 * （拿到的是编辑器缓冲区内容，可能尚未落盘）共用同一套钳制 / 截断语义，
 * 避免两条通路对 startLine / endLine 的解释发生漂移。
 */
export function sliceLines(
  lines: string[],
  opts: { startLine?: number; endLine?: number; maxLines?: number } = {},
): FileRangeResult {
  const totalLines = lines.length;
  const max = opts.maxLines ?? DEFAULT_RANGE_LINES;
  const start = clampLine(opts.startLine ?? 1, totalLines);
  const maxEnd = start + max - 1;
  let end = opts.endLine != null ? clampLine(opts.endLine, totalLines) : totalLines;
  end = Math.min(end, maxEnd);
  if (end < start) end = start;
  const content = lines
    .slice(start - 1, end)
    .map((text, i) => `${start + i}| ${text}`)
    .join('\n');
  return { content, startLine: start, endLine: end, totalLines };
}

/**
 * 读取文件的指定行号范围（1-based 含），返回带行号的内容，供 grep 定位后精读。
 * 单次最多 maxLines 行（缺省 200）；二进制 / 超大 / 越界走 readLines 与 resolveTarget 护栏。
 *
 * 注意：本函数**只读磁盘**。目标文件在编辑器中有未保存改动时应改用
 * `ctx.readFile(...)` 取有效内容后再交给 `sliceLines`，否则会读到过期内容（P0-1）。
 */
export function readFileRange(
  root: RootSpec,
  allowedDirs: string[],
  filePath: string,
  opts: { startLine?: number; endLine?: number; maxLines?: number } = {},
): FileRangeResult {
  const resolved = resolveTarget(root, allowedDirs, filePath);
  const lines = readLinesSync(resolved, MAX_RANGE_FILE_BYTES);
  if (lines === null) throw new Error('无法读取文件内容（二进制或超大）');
  return sliceLines(lines, opts);
}

// ---------------------------------------------------------------------------
// 只读搜索：grep（跨文件关键字搜索）与 glob（文件名通配匹配）
// ---------------------------------------------------------------------------

export interface GrepMatch {
  /** 匹配文件绝对路径 */
  file: string;
  /** 1-based 行号 */
  line: number;
  /** 匹配行内容（已截断） */
  text: string;
}

export interface GrepResult {
  matches: GrepMatch[];
  truncated: boolean;
  /**
   * 遍历是否因预算（深度 / 条目 / 时间）提前中止。
   *
   * 与 `truncated` 分开表达的原因：`truncated` 只说明"结果被裁过"，而本字段说明**搜索本身没跑完** ——
   * 此时"无匹配"是不可断言的结论。调用方必须据此换一套文案，否则模型会把"没搜完"读成
   * "代码里没有这个符号"，接着反复换模式重试。
   */
  walkExhausted: boolean;
}

export interface GlobResult {
  files: string[];
  truncated: boolean;
  /** 同 `GrepResult.walkExhausted`：遍历被预算截断时"无匹配文件"不可断言 */
  walkExhausted: boolean;
}

const SKIP_DIRS = new Set(['.git', 'node_modules']);
const MAX_GREP_RESULTS = 200;
const MAX_GLOB_RESULTS = 200;
const MAX_GREP_LINE_LEN = 200;
const MAX_GREP_FILE_BYTES = 1024 * 1024;
/**
 * grep 一次并发读取的文件数。
 *
 * 取 8 的理由：libuv 线程池默认 4 个线程，8 个在飞足以把磁盘读填满；
 * 再多只会抬高同时打开的文件句柄数与内存（单文件最大 1MB），换不来吞吐。
 */
const GREP_READ_CONCURRENCY = 8;
/** grep pattern 长度上限：正则交给 V8 编译，防御性地挡住天量回溯型输入。 */
const MAX_GREP_PATTERN_LEN = 1000;
/**
 * 行号范围读取的独立大小上限（grep 之外，允许精读更大的单个文件）。
 * 也用作 realAgent 在「脏文档优先」通路下取内容时的字节上限，
 * 避免被常规 64KB 上限截断而取不到目标行。
 */
export const MAX_RANGE_FILE_BYTES = 16 * 1024 * 1024;

/** `*` 通配 → 正则（匹配 basename：`*` 匹配任意字符序列，其余字符转义）。 */
function globToRegex(pattern: string): RegExp {
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('^' + pattern.split('*').map(escape).join('.*') + '$');
}

/**
 * 把 grep 的 pattern 编译为正则；非法正则返回 null（调用方回退字面量匹配）。
 *
 * 为什么必须支持正则：模型天然会写 `a|b|c`、`foo.*bar`、`\bname\b` 这类模式
 * （与 grep / ripgrep 的直觉一致）。早期实现只做字面量 `includes`，于是"多选一"的搜索
 * 一律返回无匹配 —— 模型会误判成"代码里没有这个符号"，接着反复换模式重试（实测一轮连错
 * 五次、把过程面板刷满）。这里按正则解析，语义与标准搜索工具对齐；
 * 非法正则（例如落单的 `(`）回退字面量，保证任何输入都给确定结果而不是抛错。
 */
function compilePattern(needle: string): RegExp | null {
  try {
    return new RegExp(needle);
  } catch {
    return null;
  }
}

/**
 * 递归遍历的预算上限。
 *
 * 三条上限分别挡住三种失控：条目数（宽而平的大仓库）、深度（深而窄的目录树）、
 * 墙钟时间（单个超大目录）。超限即停止遍历并置 `exhausted`，调用方据此把 `truncated` 置真 ——
 * **宁可给"结果不完整"的明确信号，也不要静默返回半份结果**（后者会被模型误读成"确实没有该符号"，
 * 接着反复换模式重试，把工具预算耗光）。
 *
 * 为什么异步化之后预算还要留：异步只解决了"不阻塞事件循环"，没解决"搜索可能跑很久"。
 * 实测 2 万个 2KB 文件光读盘就超过 3 秒，十万级仓库更久；没有墙钟上限，模型一次写宽的 glob
 * 就会把会话拖进长时间等待。工作区里若存在 symlink 环，没有深度与 visited 约束则永不终止。
 */
export interface WalkLimits {
  /** 最大递归深度（搜索根为 0） */
  maxDepth: number;
  /** 单次遍历最多检查的目录项数 */
  maxEntries: number;
  /** 单次遍历的墙钟时间预算（毫秒） */
  timeBudgetMs: number;
}

export const DEFAULT_WALK_LIMITS: WalkLimits = {
  maxDepth: 24,
  maxEntries: 30_000,
  timeBudgetMs: 3_000,
};

/** 一次遍历的共享状态；调用方持有它，遍历结束后读 `exhausted` 判断是否被预算截断。 */
export interface WalkState {
  /** 已进入目录的 canonical（realpath）路径 —— 按它去重，切断 symlink 环 */
  visited: Set<string>;
  /** 已检查的目录项计数 */
  entries: number;
  /** 是否因深度 / 条目 / 时间上限提前中止 */
  exhausted: boolean;
  /** 墙钟截止时刻（由 createWalkState 按预算计算） */
  deadline: number;
}

export function createWalkState(limits: WalkLimits = DEFAULT_WALK_LIMITS): WalkState {
  return {
    visited: new Set(),
    entries: 0,
    exhausted: false,
    deadline: Date.now() + limits.timeBudgetMs,
  };
}

/**
 * 递归遍历目录下所有文件，惰性产出绝对路径；受 `WalkLimits` 预算约束。
 *
 * 为什么是异步 generator（B-2）：同步版会把事件循环从头占到尾 —— 实测 4000 个文件就占满
 * 3 秒预算、期间 5ms 定时器一次都没被调度，daemon 的心跳、流式增量、工具结果回传全排在
 * 这一趟遍历后面，用户感知是"打字一顿一顿"。改成 await 后每读一个目录都让出一次事件循环，
 * 停顿从"整个遍历时长"降到"单次 readdir"。
 *
 * 进入每个目录前做 realpath canonical 校验：Windows junction / 符号链接目录可能被 isDirectory()
 * 报告为 true，跟随会逃出搜索根 —— 与 paths.ts 同源的 canonical 护栏必须在此一并拦截。
 * 同一个 canonical 目录只进入一次（`state.visited`），因此 symlink 环不会造成无限递归。
 */
export async function* walkFiles(
  dir: string,
  rootCanon: string,
  limits: WalkLimits = DEFAULT_WALK_LIMITS,
  state: WalkState = createWalkState(limits),
  depth = 0,
): AsyncGenerator<string> {
  if (state.exhausted) return;
  if (
    depth > limits.maxDepth ||
    state.entries >= limits.maxEntries ||
    Date.now() > state.deadline
  ) {
    state.exhausted = true;
    return;
  }

  // 根只解析一次，而且必须与下面解析 dir 用同一个 realpath 实现。
  // 实测（Node 20.20.2 / windows-latest）：fs.realpathSync 不展开 Windows 8.3 短名
  // （原样保留 RUNNER~1 这种形式），fs.promises.realpath 会展开成 runneradmin 的长名。
  // 两侧取自不同实现时，isPathInside 的词法前缀比对必然不等 —— 每个目录都被判成"逃逸"，
  // 整趟遍历静默返回零文件，而且 exhausted 仍是 false（连"没搜完"都不会报）。
  // 本地临时目录没有短名，所以只有 CI 上会红。
  if (depth === 0) {
    try {
      rootCanon = await fs.promises.realpath(rootCanon);
    } catch {
      return;
    }
  }

  let real: string;
  try {
    real = await fs.promises.realpath(dir);
  } catch {
    return;
  }
  if (!isPathInside(rootCanon, real)) return; // 逃逸：拦截
  if (state.visited.has(real)) return; // symlink 环 / 重复路径：同一个目录只进一次
  state.visited.add(real);

  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (state.entries >= limits.maxEntries || Date.now() > state.deadline) {
      state.exhausted = true;
      return;
    }
    state.entries++;
    if (SKIP_DIRS.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) yield* walkFiles(full, rootCanon, limits, state, depth + 1);
    else if (e.isFile()) yield full;
  }
}

function isBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/** 把已读到的字节拆成行；二进制 / 超出上限返回 null。同步与异步两条读路径共用这一处判定。 */
function toLines(raw: Buffer, maxBytes: number): string[] | null {
  if (raw.length > maxBytes) return null;
  if (isBinary(raw)) return null;
  return raw.toString('utf8').split('\n');
}

/**
 * 异步读文件并拆行；二进制 / 超出 maxBytes / 不可读返回 null。
 *
 * grep 遍历一律走这条：每读一个文件都让出一次事件循环，不会把整趟搜索变成一个同步块。
 */
async function readLines(
  file: string,
  maxBytes: number = MAX_GREP_FILE_BYTES,
): Promise<string[] | null> {
  try {
    // 先 stat 再读：超大文件不必整个读进内存才发现该跳过
    const st = await fs.promises.stat(file);
    if (st.size > maxBytes) return null;
    return toLines(await fs.promises.readFile(file), maxBytes);
  } catch {
    return null;
  }
}

/**
 * 同步读文件并拆行，仅供 `readFileRange` 使用。
 *
 * 为什么还留一条同步路径：`readFileRange` 读的是单个文件的一段行，读量有独立上限
 * （`MAX_RANGE_FILE_BYTES`，16MB），不存在"遍历成千上万个文件"那种累积阻塞；
 * 为它单独改签名会波及全部调用点，收益与改动面不成比例。目录遍历才是必须异步的那条路。
 */
function readLinesSync(file: string, maxBytes: number = MAX_GREP_FILE_BYTES): string[] | null {
  try {
    if (fs.statSync(file).size > maxBytes) return null;
    return toLines(fs.readFileSync(file), maxBytes);
  } catch {
    return null;
  }
}

/**
 * 在指定目录（默认工作区根）递归搜索匹配 pattern 的行，返回「文件:行号:内容」。
 *
 * pattern 按**正则**解析（非法正则回退为字面量），与 grep / ripgrep 语义一致：
 * `a|b|c`、`foo.*bar` 这类模型常用写法一次就能命中，不再被误判成"无匹配"。
 */
export async function grepFiles(
  root: RootSpec,
  allowedDirs: string[],
  pattern: string,
  opts: { dir?: string; include?: string; maxResults?: number } = {},
): Promise<GrepResult> {
  const needle = String(pattern ?? '');
  if (!needle) throw new Error('grep 需要非空 pattern');
  if (needle.length > MAX_GREP_PATTERN_LEN) {
    throw new Error(`grep pattern 过长（上限 ${MAX_GREP_PATTERN_LEN} 字符）`);
  }
  const needleRx = compilePattern(needle);
  const base = resolveTarget(root, allowedDirs, opts.dir || primaryRoot(root));
  const includeRx = opts.include ? globToRegex(String(opts.include)) : null;
  const maxResults = opts.maxResults ?? MAX_GREP_RESULTS;
  const matches: GrepMatch[] = [];
  let truncated = false;

  const walk = createWalkState();

  // 分批并发读、按遍历序匹配：
  // 并发是为了让磁盘读真正并行（串行 await 等于一次只能有一个读在飞），
  // 按序匹配是为了让结果顺序与同步实现**逐字相同** —— 模型正是靠这个顺序判断"哪几行在一起"。
  const batch: string[] = [];

  const flushBatch = async (): Promise<boolean> => {
    const texts = await Promise.all(batch.map((file) => readLines(file)));
    for (let b = 0; b < batch.length; b += 1) {
      const lines = texts[b];
      if (lines === null) continue;
      const file = batch[b];
      for (let i = 0; i < lines.length; i += 1) {
        const hit = needleRx ? needleRx.test(lines[i]) : lines[i].includes(needle);
        if (!hit) continue;
        if (matches.length >= maxResults) {
          truncated = true;
          batch.length = 0;
          return true;
        }
        matches.push({ file, line: i + 1, text: lines[i].slice(0, MAX_GREP_LINE_LEN) });
      }
    }
    batch.length = 0;
    return false;
  };

  for await (const file of walkFiles(base, base, DEFAULT_WALK_LIMITS, walk)) {
    if (includeRx && !includeRx.test(path.basename(file))) continue;
    batch.push(file);
    if (batch.length < GREP_READ_CONCURRENCY) continue;
    if (await flushBatch()) break;
  }
  // 尾巴：不足一批的剩余文件仍要处理（否则最后几个文件永远搜不到）
  if (!truncated && batch.length > 0) await flushBatch();
  // 遍历被预算截断 → 结果不完整，必须让调用方（模型）看见，而不是静默给半份
  if (walk.exhausted) truncated = true;
  return { matches, truncated, walkExhausted: walk.exhausted };
}

/** 在指定目录（默认工作区根）递归匹配 basename 通配模式的文件，返回绝对路径列表。 */
export async function globFiles(
  root: RootSpec,
  allowedDirs: string[],
  pattern: string,
  opts: { dir?: string; maxResults?: number } = {},
): Promise<GlobResult> {
  const pat = String(pattern ?? '');
  if (!pat) throw new Error('glob 需要非空 pattern');
  const base = resolveTarget(root, allowedDirs, opts.dir || primaryRoot(root));
  const rx = globToRegex(pat);
  const maxResults = opts.maxResults ?? MAX_GLOB_RESULTS;
  const files: string[] = [];
  let truncated = false;

  const walk = createWalkState();
  for await (const file of walkFiles(base, base, DEFAULT_WALK_LIMITS, walk)) {
    if (!rx.test(path.basename(file))) continue;
    if (files.length >= maxResults) {
      truncated = true;
      break;
    }
    files.push(file);
  }
  // 与 grep 同理：被预算截断的遍历属于"结果不完整"，必须显式回报
  if (walk.exhausted) truncated = true;
  return { files, truncated, walkExhausted: walk.exhausted };
}

export function writeTextFile(
  root: RootSpec,
  allowedDirs: string[],
  filePath: string,
  content: string,
): void {
  const resolved = resolveTarget(root, allowedDirs, filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o755 });
  fs.writeFileSync(resolved, content, { encoding: 'utf8', mode: 0o644 });
}

/**
 * 删除文件（P2-6 会话回滚里"撤销新建"用），仍受 canonical 路径护栏约束。
 *
 * 目标不存在视为成功（ENOENT 吞掉）：回滚可能被点第二次，而"它已经不在那儿了"
 * 与"我们要的结果"一致，不该报成失败让用户以为没回滚干净。
 */
export function deleteFile(root: RootSpec, allowedDirs: string[], filePath: string): void {
  const resolved = resolveTarget(root, allowedDirs, filePath);
  try {
    fs.unlinkSync(resolved);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}

/**
 * 读取文件旧内容（用于补丁 diff；文件不存在时返回 undefined），仍受 canonical 路径护栏约束。
 *
 * 只读前 `MAX_RANGE_FILE_BYTES` 个字节：调用方是补丁落地前的乐观锁比较，而目标文件可能是
 * 任意大的日志 / SQL 备份 —— 为了比一次就把整个文件读进内存不值得。截断只会让"与快照一致"
 * 更保守（多半判成冲突，由 `checkPatchConflict` 拒绝覆盖），不会放过真实冲突。
 */
export function tryReadFile(
  root: RootSpec,
  allowedDirs: string[],
  filePath: string,
): string | undefined {
  const resolved = resolveTarget(root, allowedDirs, filePath);
  try {
    return readTextCapped(resolved, MAX_RANGE_FILE_BYTES).content;
  } catch {
    return undefined;
  }
}

/**
 * 补丁落地前的乐观并发校验（P0-2）。
 *
 * Agent 在发出 `file.patch.pending` 时对目标文件拍了快照（`oldContent`），但用户可能在
 * 看到 Diff、点「应用」之前的这段窗口里从外部改动了该文件（编辑器保存 / 另一个工具 / 另一个
 * 会话的补丁）。旧实现 accept 后直接 `writeTextFile`，会把那段并发修改**静默覆盖**。
 *
 * 这里以「快照 vs 当前磁盘内容」为乐观锁：不一致即判定为冲突，由调用方拒绝应用并显式回报，
 * 而不是悄悄吞掉用户的改动。文件不存在（undefined）与快照 undefined 视为一致——覆盖语义都
 * 是"从无到有"的新建，不构成冲突。
 *
 * @returns `{ ok: true }` 或 `{ ok: false, conflict: true, currentContent }`
 */
export function checkPatchConflict(
  root: RootSpec,
  allowedDirs: string[],
  filePath: string,
  expectedOldContent: string | undefined,
): { ok: true } | { ok: false; conflict: true; currentContent: string | undefined } {
  // 超过读取上限的文件只能看到前缀，逐字比较已不可信 —— 直接判冲突。
  // 拿"前 N 字节"与快照相同就去覆盖整个文件，代价（丢掉文件余下部分）远高于
  // 让用户重新发起一次修改，所以这里宁可误判冲突也不放行。
  try {
    if (fs.statSync(resolveTarget(root, allowedDirs, filePath)).size > MAX_RANGE_FILE_BYTES) {
      return { ok: false, conflict: true, currentContent: undefined };
    }
  } catch {
    // 取不到大小（文件不存在 / 无权限）：交给下面的 tryReadFile 按既有语义判定
  }
  const current = tryReadFile(root, allowedDirs, filePath);
  if (current === expectedOldContent) return { ok: true };
  return { ok: false, conflict: true, currentContent: current };
}

// ---------------------------------------------------------------------------
// 命令策略（默认拒绝）
// ---------------------------------------------------------------------------

export interface CommandPolicy {
  /** 允许的命令前缀白名单；空 = 不额外限制（但内置高危规则仍生效） */
  allowPrefixes?: string[];
  /** 追加的拒绝命令片段（正则） */
  denyPatterns?: RegExp[];
}

/**
 * 命令片段里「不改变被审对象」的启动器 / 包装器。跳过它们，才看得见真正要执行的程序：
 * `sudo rm -rf /` 的被审对象是 `rm`，不是 `sudo`。
 *
 * 解释器类前缀（`cmd /c`、`sh -c`、`xargs`）**不在此列**：它们之后跟的不是"同一个命令"，
 * 而是另一条要重新解析的命令串，跳过反而会漏判（`sh -c 'rm -rf /'` 的真实程序在字符串里）。
 */
const PROGRAM_LAUNCHERS = new Set([
  'sudo',
  'doas',
  'env',
  'command',
  'exec',
  'nohup',
  'nice',
  'time',
  'setsid',
]);

/**
 * 按空白把命令片段切成 token，但**保留引号与其内部空白**：
 * `"C:\Program Files\rm.exe" -rf /` 必须切出 `"C:\Program Files\rm.exe"` 与 `-rf` 两段，
 * 否则带空格的安装路径会被拆散，程序名规范化也就无从谈起。
 */
function tokenizeCommandSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (const ch of segment) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (current) tokens.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

/**
 * 去掉 token 外层成对引号。**只对"用于匹配的文本"做**（这份文本永远不会被执行）：
 * `rm "-rf" /` 与 `rm -rf /` 是同一个行为，拒绝规则不该因为引号就看不见它。
 *
 * 代价是可能多拦一些"把危险形态当普通字符串参数"的命令（`echo "rm" "-rf" "/"`）。
 * 这类误伤只会让命令退回人工审批，而漏判的代价是直接执行破坏性命令，两边不对称。
 */
function unquoteToken(token: string): string {
  const paired = token.match(/^(['"])([\s\S]*)\1$/);
  return paired ? paired[2] : token;
}

/**
 * 把命令里每个片段的**程序名**换成规范化形态（`rm.exe` → `rm`、`/bin/del.cmd` → `del`、
 * `C:\Windows\System32\format.com` → `format`），参数 token 原样保留。
 *
 * 存在的理由：拒绝规则与风险分级都是对**命令文本**跑正则，而正则里程序名后面紧跟的是
 * `\s+`。带扩展名（`rm.exe -rf /`）或带引号（`rm "-rf" /`）的写法都让这个空白落空，
 * 于是硬拒绝整层不生效 —— 用户以为"这类命令根本跑不起来"，实际只是降级成需要审批。
 * 比对前先规范化，等于把"程序是谁"和"参数长成什么样"分开判，绕不过去。
 *
 * **只用于匹配，不用于放行**：`allowPrefixes` 仍按原始文本比对，避免规范化把白名单放大。
 */
export function normalizeCommandPrograms(command: string): string {
  const parts = command.split(/(&&|\|\||;|\||\r?\n)/);
  return parts
    .map((part) => {
      if (part === '&&' || part === '||' || part === ';' || part === '|') return part;
      if (part === '\n' || part === '\r\n') return part;
      const tokens = tokenizeCommandSegment(part);
      if (tokens.length === 0) return part;
      // 跳过前导环境变量赋值（`FOO=1 rm -rf /`）与启动器，落到真正的程序 token
      let index = 0;
      while (index < tokens.length) {
        const token = tokens[index];
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
          index++;
          continue;
        }
        if (PROGRAM_LAUNCHERS.has(token.toLowerCase())) {
          index++;
          continue;
        }
        break;
      }
      if (index >= tokens.length) return part;
      const program = programOf(tokens[index]);
      const head = tokens.slice(0, index).map(unquoteToken);
      const rest = tokens.slice(index + 1).map(unquoteToken);
      // 保留片段自身的首尾空白，使 `ls && rm.exe -rf x` 规范化后仍是 `ls && rm -rf x`
      // 而不是 `ls&&rm -rf x` —— 连接符两侧的空白对若干正则（`\s`）是有意义的。
      const lead = part.match(/^\s*/)?.[0] ?? '';
      const trail = part.match(/\s*$/)?.[0] ?? '';
      return `${lead}${[...head, program || unquoteToken(tokens[index]), ...rest].join(' ')}${trail}`;
    })
    .join('');
}

/**
 * 内置高危拒绝规则（始终生效，与调用方 denyPatterns 取并集）。
 * 覆盖常见破坏性/危险形态：递归强制删除、fork bomb、磁盘格式化、直接写块设备、
 * curl|sh 管道执行、关机/重启、Windows 磁盘格式化与递归删除。
 */
export const DEFAULT_DENY_PATTERNS: RegExp[] = [
  // rm 递归 + 强制（rm -rf / -fr / -r -f / --recursive --force 等）
  /\brm\s+(-rf|-fr|--recursive|--force|-r\s+-f|-f\s+-r)\b/i,
  // fork bomb
  /:\(\)\s*\{/,
  /:\|\s*;\s*\}/,
  // 磁盘格式化 / 直接写块设备
  /\bmkfs(\.[a-z0-9]+)?\b(\s+[^\s]*)?/i,
  /\bdd\s+if=.*of=\/dev\/(sd|hd|nvme|xvd|disk)/is,
  />\s*\/dev\/(sd|hd|nvme|xvd|disk)/,
  // 关机 / 重启 / 挂起
  /\b(shutdown|reboot|halt|poweroff)\b/i,
  // curl|wget 管道给 shell 执行
  /(curl|wget)[^\r\n|]*\|\s*(ba)?sh\b/i,
  // 显式 eval 执行
  /\beval\s*[({]/i,
  // Windows：format C:、rd /s /q、del /f /s /q
  /\bformat\s+[a-z]:/i,
  /\brd\s+\/s\s+\/q\b/i,
  /\bdel\s+\/f\s+\/s\s+\/q\b/i,
];

export interface CommandDecision {
  allowed: boolean;
  reason?: string;
}

export function evaluateCommandPolicy(
  command: string,
  policy: CommandPolicy = {},
): CommandDecision {
  const trimmed = (command ?? '').trim();
  if (!trimmed) return { allowed: false, reason: '命令为空' };

  const denyPatterns = [...DEFAULT_DENY_PATTERNS, ...(policy.denyPatterns ?? [])];
  // 原文与"程序名规范化后"的文本都要过一遍：前者保住既有形态（`curl … | sh`、fork bomb
  // 这类根本没有程序名的写法），后者堵住 `rm.exe -rf /`、`rm "-rf" /` 这种让正则里
  // `程序名 + 空白` 落空的写法。
  const normalized = normalizeCommandPrograms(trimmed);
  const normalizedHit = normalized !== trimmed;
  for (const re of denyPatterns) {
    if (!re.test(trimmed) && !(normalizedHit && re.test(normalized))) continue;
    if (!normalizedHit) return { allowed: false, reason: `命令命中拒绝规则：${re}` };
    const shown = normalized.length > 80 ? `${normalized.slice(0, 80)}…` : normalized;
    return { allowed: false, reason: `命令命中拒绝规则：${re}（按程序名规范化后为「${shown}」）` };
  }
  if (policy.allowPrefixes?.length) {
    const matched = policy.allowPrefixes.some((prefix) => trimmed.startsWith(prefix));
    if (!matched) {
      return {
        allowed: false,
        reason: `命令不在白名单前缀内（${policy.allowPrefixes.join(', ')}）`,
      };
    }
  }
  return { allowed: true };
}

export interface CommandRunResult {
  ok: boolean;
  output: string;
  durationMs: number;
}

// ---------------------------------------------------------------------------
// 审批风险分级（P2-9）
// ---------------------------------------------------------------------------

/** 审批风险等级。UI 据此差异化呈现（文案 / 配色 / 二次确认强度）。 */
export type RiskLevel = 'low' | 'medium' | 'high';

/**
 * 高危：**删除 / 破坏性 / 系统级**动作，后果不可逆或影响本机全局。
 *
 * 注意这里包含若干已被 `DEFAULT_DENY_PATTERNS` 拦下的形态（如 `rm -rf`）。那不是冗余：
 * 策略拒绝只作用于走 `evaluateCommandPolicy` 的**真实** agent 路径，而风险分级还被假模型
 * （演示场景直接构造审批）与将来可能的其他审批来源使用。分级必须独立成立，不能假设
 * "策略已经挡过了"。
 */
const HIGH_RISK_PATTERNS: RegExp[] = [
  /\brm\s+-[a-z]*r/i, // rm -r / -rf / -Rf
  /\brm\s+-[a-z]*f/i, // rm -f（强制删除，不提示）
  /\brm\s+--(recursive|force)\b/i,
  /\brd\s+\/s\b/i, // Windows 递归删目录
  /\brmdir\s+\/s\b/i,
  /\bdel\s+\/[fs]\b/i, // Windows 强制/递归删除
  /\bformat\s+[a-z]:/i,
  /\bmkfs(\.\w+)?\b/i,
  /\bdd\s+if=/i,
  />\s*\/dev\/(sd|hd|nvme|xvd|disk)/i,
  /\b(shutdown|reboot|halt|poweroff)\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+clean\s+-[a-z]*[fdx]/i,
  /\bgit\s+push\b[^\n]*\s(-f|--force)\b/i,
  /\bgit\s+branch\s+-D\b/i,
  /\bnpm\s+publish\b/i,
  /\bchmod\s+-R\b/i,
  /\bchown\s+-R\b/i,
  // 杀进程只在**命令位置**算高危：要求 `kill` 之后紧跟空白或行尾。
  // 不加这条约束的话，`--kill-after=5s`（timeout 的参数）与 `./kill.sh` 都会被判成高危 ——
  // 误报一旦多起来，用户会开始无视整个等级，那比等级不够准更糟。
  /\b(kill|killall|taskkill|pkill)(\s|$)/i,
  /\btruncate\s+-s\b/i,
  /\b(drop|truncate)\s+table\b/i,
];

/**
 * 中危：**写文件 / 访问网络 / 改变版本库状态**。影响面限于工作区或外部服务，
 * 但都不是"看一眼"级别的动作。
 */
const MEDIUM_RISK_PATTERNS: RegExp[] = [
  /\b(mv|cp|mkdir|touch|ln|tee|rmdir)\b/i,
  /\b(sed|perl)\b[^\n]*\s-i\b/i, // 就地修改
  /\b(chmod|chown|attrib|icacls)\b/i,
  // git：**只列会改变状态的子命令**。只读形态（status / diff / log / show / branch /
  // `remote -v` / `tag -l` / rev-parse …）显式留给 LOW —— 否则纯读取的 `git remote -v`
  // 也会报中危，等级就失去了分辨率（原先 LOW 里那条 `remote\s+-v` 因此是**不可达的死规则**）。
  /\bgit\s+(add|commit|push|pull|fetch|checkout|switch|restore|merge|rebase|cherry-pick|reset|stash|init|clean|config|worktree|submodule)\b/i,
  /\bgit\s+tag\s+(?!-l\b|--list\b)\S/i,
  /\bgit\s+remote\s+(add|remove|rm|set-url|rename|prune|update)\b/i,
  /\b(npm|pnpm|yarn|bun)\s+(install|i|ci|add|remove|uninstall|update|upgrade)\b/i,
  /\b(pip|pip3|conda|poetry)\s+(install|uninstall|add|remove)\b/i,
  /\b(curl|wget|Invoke-WebRequest|iwr|scp|rsync|ssh|sftp|gh|docker|kubectl|terraform)\b/i,
  /\b(make|cmake|msbuild|gradle|mvn|cargo\s+build|go\s+build)\b/i,
  // 重定向写文件（`>` 覆盖 / `>>` 追加）。排除 `>&`（句柄重定向，如 2>&1）与 `>` 后再接 `>`：
  // 只要求"`>` 之后出现非空白、非 `&|>` 的字符"，这样 `2>&1` 不算写文件、`>> f` 算。
  />\s*[^\s&|>]/,
];

/**
 * 低危：**只读** —— 读取本机现状，不改变文件、不访问网络。
 *
 * 低危**不等于免审批**：它只影响 UI 的呈现强度。审批要不要发生由策略与信任白名单决定，
 * 这条边界不能因为"看起来无害"而被绕开。
 */
const LOW_RISK_PATTERNS: RegExp[] = [
  /^\s*(ls|dir|pwd|cd|echo|which|where|whoami|id|date|env|printenv|uname|hostname)\b/i,
  /^\s*(cat|type|head|tail|less|more|nl|wc|stat|file|tree)\b/i,
  /^\s*(grep|rg|find|findstr|locate|awk|cut|sort|uniq|diff|comm)\b/i,
  // git 只读：与 MEDIUM 里那条互补 —— 凡这里列出的形态，都不能同时被 MEDIUM 命中，
  // 否则本行就是"看起来生效、实际永远轮不到"的死规则（`remote -v` / `tag -l` 曾如此）。
  /^\s*git\s+(status|diff|log|show|branch|tag\s+(-l|--list)|remote\s+(-v|--verbose)|rev-parse|describe|blame|shortlog)\b/i,
  /^\s*(npm|pnpm|yarn)\s+(ls|list|view|info|outdated)\b/i,
  /^\s*(node|python|python3|java|go|rustc|gcc|clang|tsc|npx\s+--version)\s+(--version|-v|-V)\b/i,
  /^\s*(test|\[)\b/i, // shell 内置测试，纯判定
];

const RISK_ORDER: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2 };

/**
 * 判定单条命令片段的危险等级。
 *
 * 判定顺序是 **high -> medium -> low -> 缺省 medium**，这个顺序有意义：
 *  - high 先判，保证 `rm -rf` 不会被后面更宽松的规则"洗白"；
 *  - medium 早于 low，使 `cat x > y` 这类"只读命令 + 破坏性重定向"归到 medium
 *    （只看首个词会误判为 low）；
 *  - 兜底 medium 而非 low：**未知命令按中危处理**。把未知当低危等于让"没见过的写法"
 *    自动获得更弱的提示，方向反了。
 */
function classifySegment(segment: string): RiskLevel {
  // 与拒绝规则同源：先规范化程序名再匹配，`rm.exe -r x`、`del.exe /f /s /q` 才不会
  // 因为"程序名后面跟的是 `.` 不是空白"而落到兜底的 medium。
  const normalized = normalizeCommandPrograms(segment);
  const forms = normalized === segment ? [segment] : [segment, normalized];
  const anyMatch = (patterns: RegExp[]) =>
    forms.some((form) => patterns.some((re) => re.test(form)));
  if (anyMatch(HIGH_RISK_PATTERNS)) return 'high';
  if (anyMatch(MEDIUM_RISK_PATTERNS)) return 'medium';
  // 低危只看原文：它是"读数不收钱"的那一档，收紧方向只能是往上抬，不能靠规范化
  // 把带扩展名的写法顺手降成低危。LOW 的锚点后自带 `\b`，本来就容忍 `ls.exe`。
  if (LOW_RISK_PATTERNS.some((re) => re.test(segment))) return 'low';
  return 'medium';
}

/**
 * 按命令内容判定审批风险等级（P2-9）。
 *
 * 复合命令（`&&` / `||` / `;` / `|`）**取各片段中的最高等级**：`ls && rm -rf x` 的危险程度
 * 由 `rm -rf x` 决定，取首片段会得到 low —— 那是最危险的一类误判。
 */
export function classifyCommandRisk(command: string): RiskLevel {
  const text = (command ?? '').trim();
  if (!text) return 'medium'; // 空命令无从判断，按保守值
  const segments = text
    .split(/&&|\|\||;|\|/)
    .map((s) => s.trim())
    .filter(Boolean);
  let level: RiskLevel = 'low';
  for (const seg of segments) {
    const segLevel = classifySegment(seg);
    if (RISK_ORDER[segLevel] > RISK_ORDER[level]) level = segLevel;
  }
  return level;
}

/**
 * 开发模式下允许免审批自动放行的本机只读验证命令（测试 / Lint / 类型检查 / 静态校验）。
 *
 * 刻意收敛到极窄白名单：不含 `npm install`、`node -e`、`python -c`、`git push` 等可能改依赖、
 * 写外部或执行任意代码的命令；且入口必须先过 `isCompoundCommand` 与策略拒绝双门禁。
 */
const DEV_SAFE_VERIFY_PATTERNS: RegExp[] = [
  /^\s*(?:npm|pnpm|yarn)\s+(?:test|run\s+(?:test|lint|typecheck|typecheck:web|format:check|check|check:static|build|build:check))(?:\s|$)/i,
  /^\s*(?:npx\s+)?(?:vitest|jest|mocha|pytest|eslint)\b/i,
  /^\s*(?:npx\s+)?prettier\s+--check\b/i,
  /^\s*(?:npx\s+)?tsc\b[^\n]*--noEmit\b/i,
  /^\s*go\s+(?:test|vet)\b/i,
  /^\s*cargo\s+(?:test|check|clippy)\b/i,
  /^\s*(?:python|python3)\s+-m\s+(?:pytest|unittest)\b/i,
];

/**
 * 判断命令在「开发模式」下是否允许免审批直接执行。
 *
 * 必须同时满足：
 *  ① 非空且不是复合/重定向/子壳命令（防 `npm test && curl evil` 夹带）；
 *  ② 未被命令策略拒绝且不是高危命令；
 *  ③ 命中只读分级（low）或本机安全验证命令白名单。
 */
export function isDevModeAutoApprovable(command: string): boolean {
  const text = (command ?? '').trim();
  if (!text) return false;
  if (isCompoundCommand(text)) return false;
  if (!evaluateCommandPolicy(text, {}).allowed) return false;
  const risk = classifyCommandRisk(text);
  if (risk === 'high') return false;
  if (risk === 'low') return true;
  return DEV_SAFE_VERIFY_PATTERNS.some((re) => re.test(text));
}

/** 审批卡片上展示的风险说明（把等级翻译成用户能判断的一句话）。 */
export function riskReason(level: RiskLevel, command: string): string {
  const head = (command ?? '').trim().slice(0, 200);
  switch (level) {
    case 'high':
      return `高危命令：涉及删除或不可逆改动，执行前请确认目标正确。命令：${head}`;
    case 'low':
      return `只读命令（不修改文件、不访问网络），按当前策略仍需人工批准。命令：${head}`;
    default:
      return `该命令会写入文件或访问网络，需要人工批准。命令：${head}`;
  }
}

export interface CommandRunnerOptions {
  onOutput?: (stream: 'stdout' | 'stderr', chunk: string) => void;
  signal?: AbortSignal;
}

export type CommandRunner = (
  spec: SandboxedCommand,
  timeoutMs: number,
  opts?: CommandRunnerOptions,
) => Promise<{ exitCode: number | null; stdout: string; stderr: string }>;

export async function executeCommand(
  command: string,
  cwd: string,
  opts: {
    timeoutMs?: number;
    runner?: CommandRunner;
    sandbox?: CommandSandbox;
    onOutput?: (stream: 'stdout' | 'stderr', chunk: string) => void;
    signal?: AbortSignal;
  } = {},
): Promise<CommandRunResult> {
  const t0 = Date.now();
  if (opts.signal?.aborted) {
    return { ok: false, output: '命令已取消', durationMs: 0 };
  }
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const runner = opts.runner ?? defaultRunner;
  const sandbox = opts.sandbox ?? new ProcessSandbox({ workspaceRoot: cwd });
  try {
    const spec = sandbox.prepare(command, cwd);
    const { exitCode, stdout, stderr } = await runner(spec, timeoutMs, {
      onOutput: opts.onOutput,
      signal: opts.signal,
    });
    const output = [stdout, stderr].filter(Boolean).join('\n').slice(-8000) || '(无输出)';
    return { ok: exitCode === 0, output, durationMs: Date.now() - t0 };
  } catch (e) {
    return {
      ok: false,
      output: `命令执行异常：${e instanceof Error ? e.message : String(e)}`,
      durationMs: Date.now() - t0,
    };
  }
}

function defaultRunner(
  spec: SandboxedCommand,
  timeoutMs: number,
  opts?: CommandRunnerOptions,
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  // 延迟 require 避免测试环境无 child_process 场景也被加载
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- 见上：必须延迟到调用时
  const cp = require('child_process') as typeof import('child_process');
  const spawnOpts: import('child_process').SpawnOptions = {
    cwd: spec.cwd,
    env: spec.env,
    windowsHide: true,
    shell: spec.shell,
  };
  // POSIX：detached 使子进程成为进程组组长，便于超时后整组终止
  if (process.platform !== 'win32') spawnOpts.detached = true;

  return new Promise((resolve, reject) => {
    const child = cp.spawn(spec.command, spec.args, spawnOpts);
    let stdout = '';
    let stderr = '';
    // 单流累积上限：防止 fork bomb 等命令的输出撑爆内存
    const MAX_CAPTURE = 1024 * 1024;
    let killed = false;
    let aborted = false;
    let settled = false;

    const timer = setTimeout(() => {
      killed = true;
      killTree(cp, child);
    }, timeoutMs);

    const onAbort = () => {
      aborted = true;
      killTree(cp, child);
    };
    if (opts?.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout?.on('data', (d: Buffer) => {
      const text = d.toString();
      if (stdout.length < MAX_CAPTURE) stdout += text.slice(0, MAX_CAPTURE - stdout.length);
      if (text && opts?.onOutput) opts.onOutput('stdout', text);
    });
    child.stderr?.on('data', (d: Buffer) => {
      const text = d.toString();
      if (stderr.length < MAX_CAPTURE) stderr += text.slice(0, MAX_CAPTURE - stderr.length);
      if (text && opts?.onOutput) opts.onOutput('stderr', text);
    });
    const cleanup = () => {
      clearTimeout(timer);
      opts?.signal?.removeEventListener('abort', onAbort);
    };
    const settle = (fn: () => void) => {
      if (!settled) {
        settled = true;
        fn();
      }
    };
    child.on('error', (err: Error) => {
      cleanup();
      settle(() => reject(err));
    });
    child.on('close', (code: number | null) => {
      cleanup();
      // 取消按 SIGINT 传统退出码 130，超时被杀以传统 timeout 退出码 124 表示
      const finalCode = aborted ? 130 : killed ? 124 : code;
      settle(() => resolve({ exitCode: finalCode, stdout, stderr }));
    });
  });
}

/** 终止整棵进程树：Windows 走 taskkill /T /F，POSIX 用负 pid 杀进程组。 */
function killTree(
  cp: typeof import('child_process'),
  child: import('child_process').ChildProcess,
): void {
  try {
    if (process.platform === 'win32') {
      if (child.pid)
        cp.execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    } else if (child.pid) {
      process.kill(-child.pid, 'SIGKILL');
    }
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* ignore */
    }
  }
}

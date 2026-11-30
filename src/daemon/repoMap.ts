/**
 * 轻量代码库索引与符号地图（Repo Map，Spec 001 / US1）。
 *
 * 目标：在首轮推理前为真实 Agent 提供一份紧凑、带顶层符号摘要的工作区结构地图，
 * 同时向常规与计划模式开放只读工具 `repo_map` 按需深挖子目录。
 *
 * 安全与预算护栏：
 *  - 零外部依赖：纯行级多语言顶层符号提取（TS/JS/Python/Go/Rust/Java/C/C++/C#/Markdown）；
 *  - 规范路径校验：所有根与子项统一经 `fs.promises.realpath` + `isPathInside` / `assertPathInsideAny`
 *    校验，拒绝指向工作区外的符号链接 / Windows junction / ADS / 保留设备名；
 *  - 硬资源上限：最大文件数、单文件读字节上限、墙钟时间预算与注入字符上限，大仓库不卡死不 OOM；
 *  - 内存增量缓存：按规范路径 + `mtimeMs` + `size` 缓存已提取符号，未改文件不重读不重解析。
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  assertPathInsideAny,
  hasWindowsAds,
  hasWindowsDosDevice,
  isPathInside,
  PathError,
} from './paths';
import { readTextCapped } from './tools';

/** 默认首轮注入系统提示词的字符上限。 */
export const DEFAULT_REPO_MAP_MAX_CHARS = 4_000;
/** 单次扫描最多纳入索引的源码文件数。 */
export const MAX_REPO_MAP_FILES = 600;
/** 单文件读取上限（字节），足够覆盖顶层声明与主要导出符号。 */
export const MAX_REPO_MAP_FILE_BYTES = 24 * 1024;
/** 单次目录遍历时间预算（毫秒），防止超大型仓库拖慢会话启动。 */
export const REPO_MAP_TIME_BUDGET_MS = 350;
/** 单文件最多保留的顶层符号数。 */
export const MAX_SYMBOLS_PER_FILE = 16;
/** 单条符号展示最大长度。 */
const MAX_SYMBOL_LEN = 80;
/** 目录遍历最大深度。 */
const MAX_SCAN_DEPTH = 16;
/** 目录项检查总数硬上限。 */
const MAX_SCAN_ENTRIES = 12_000;

/** 索引默认跳过的非源码与本地辅助目录。 */
export const REPO_MAP_IGNORED_DIRS: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  'dist',
  'out',
  'out-tsc',
  'build',
  'coverage',
  '.codehelm',
  '.dsh',
  '.specify',
  '.agents',
  '.diffsonar',
  '.cursor',
  '.workbuddy',
  '__pycache__',
  '.venv',
  'venv',
  'target',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  'vendor',
  '.idea',
  '.vscode',
  '.vscode-test',
]);

export type RepoLanguage = 'ts' | 'js' | 'py' | 'go' | 'rs' | 'java' | 'c' | 'cs' | 'md';

const EXT_TO_LANG: Readonly<Record<string, RepoLanguage>> = {
  '.ts': 'ts',
  '.tsx': 'ts',
  '.mts': 'ts',
  '.cts': 'ts',
  '.js': 'js',
  '.jsx': 'js',
  '.mjs': 'js',
  '.cjs': 'js',
  '.py': 'py',
  '.go': 'go',
  '.rs': 'rs',
  '.java': 'java',
  '.c': 'c',
  '.h': 'c',
  '.cc': 'c',
  '.cpp': 'c',
  '.hpp': 'c',
  '.cs': 'cs',
  '.md': 'md',
};

export interface RepoFileEntry {
  rootIndex: number;
  rootLabel: string;
  relPath: string;
  absPath: string;
  mtimeMs: number;
  size: number;
  language: RepoLanguage;
  symbols: string[];
}

export interface RepoMapSnapshot {
  /** 拼入系统提示词或作为 `repo_map` 工具结果的完整段落。 */
  section: string;
  /** 本次索引覆盖的源码文件总数。 */
  totalIndexed: number;
  /** 本次实际输出的条目数。 */
  shownFiles: number;
  /** 因预算上限省略的条目数。 */
  omittedFiles: number;
  /** 命中增量缓存未重读的文件数。 */
  cacheHits: number;
  /** 本次新读取并解析的文件数。 */
  reparsed: number;
  /** 输出字符数。 */
  chars: number;
  /** 是否因文件数、时间预算或字符预算被截断。 */
  truncated: boolean;
  /** 本次构建耗时（毫秒）。 */
  durationMs: number;
}

export interface RepoMapBuildOptions {
  /** 当前用户提示词（用于相关性排序）。 */
  prompt?: string;
  /** 当前附件文件路径列表（高优先级加权）。 */
  attachmentPaths?: readonly string[];
  /** 可选子目录（供 `repo_map` 工具按需聚焦；缺省扫描全部工作区根）。 */
  subpath?: string;
  /** 允许查看的额外目录白名单（来自 ConnectionCapabilities.allowedDirs）。 */
  allowedDirs?: readonly string[];
  /** 输出字符预算（钳制在 [400, 16000]，缺省 DEFAULT_REPO_MAP_MAX_CHARS）。 */
  maxChars?: number;
  /** 最大索引文件数（测试可调小）。 */
  maxFiles?: number;
  /** 扫描时间预算（毫秒）。 */
  timeBudgetMs?: number;
}

interface CachedFileSymbols {
  mtimeMs: number;
  size: number;
  language: RepoLanguage;
  symbols: string[];
}

/** 根据扩展名识别受支持的源码语言；不在清单内返回 undefined。 */
export function detectSourceLanguage(filePath: string): RepoLanguage | undefined {
  const ext = path.extname(filePath).toLowerCase();
  return EXT_TO_LANG[ext];
}

function pushSymbol(list: string[], seen: Set<string>, raw: string): void {
  if (list.length >= MAX_SYMBOLS_PER_FILE) return;
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return;
  const clipped =
    cleaned.length > MAX_SYMBOL_LEN ? cleaned.slice(0, MAX_SYMBOL_LEN - 1) + '…' : cleaned;
  if (seen.has(clipped)) return;
  seen.add(clipped);
  list.push(clipped);
}

/**
 * 零依赖行级顶层符号提取器。
 *
 * 只抓取顶层声明（无缩进或导出前缀），刻意忽略函数体内局部声明以保持高信噪比。
 */
export function extractFileSymbols(content: string, language: RepoLanguage): string[] {
  const symbols: string[] = [];
  const seen = new Set<string>();
  const lines = content.split(/\r?\n/);

  for (const line of lines) {
    if (symbols.length >= MAX_SYMBOLS_PER_FILE) break;
    if (!line || line.length > 400) continue;

    switch (language) {
      case 'ts':
      case 'js': {
        let m: RegExpMatchArray | null;
        if (
          (m = line.match(
            /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/,
          ))
        ) {
          pushSymbol(symbols, seen, `${m[1]} ${m[2]}`);
        } else if (
          (m = line.match(
            /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/,
          ))
        ) {
          pushSymbol(symbols, seen, `fn ${m[1]}`);
        } else if ((m = line.match(/^export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\b/))) {
          pushSymbol(symbols, seen, `const ${m[1]}`);
        } else if ((m = line.match(/^(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/))) {
          pushSymbol(symbols, seen, `export ${m[1]}`);
        }
        break;
      }
      case 'py': {
        let m: RegExpMatchArray | null;
        if ((m = line.match(/^class\s+([A-Za-z_]\w*)/))) {
          pushSymbol(symbols, seen, `class ${m[1]}`);
        } else if ((m = line.match(/^(?:async\s+)?def\s+([A-Za-z_]\w*)/))) {
          pushSymbol(symbols, seen, `def ${m[1]}`);
        }
        break;
      }
      case 'go': {
        let m: RegExpMatchArray | null;
        if ((m = line.match(/^type\s+([A-Za-z_]\w*)\s+(struct|interface)\b/))) {
          pushSymbol(symbols, seen, `${m[2]} ${m[1]}`);
        } else if ((m = line.match(/^type\s+([A-Za-z_]\w*)\b/))) {
          pushSymbol(symbols, seen, `type ${m[1]}`);
        } else if ((m = line.match(/^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/))) {
          pushSymbol(symbols, seen, `func ${m[1]}`);
        }
        break;
      }
      case 'rs': {
        let m: RegExpMatchArray | null;
        if (
          (m = line.match(
            /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(fn|struct|enum|trait|mod)\s+([A-Za-z_]\w*)/,
          ))
        ) {
          pushSymbol(symbols, seen, `${m[1]} ${m[2]}`);
        }
        break;
      }
      case 'java':
      case 'cs': {
        let m: RegExpMatchArray | null;
        if (
          (m = line.match(
            /^\s*(?:public|protected|internal)\s+(?:static\s+)?(?:abstract\s+|final\s+|sealed\s+|partial\s+)*(class|interface|enum|record|struct)\s+([A-Za-z_]\w*)/,
          ))
        ) {
          pushSymbol(symbols, seen, `${m[1]} ${m[2]}`);
        }
        break;
      }
      case 'c': {
        let m: RegExpMatchArray | null;
        if ((m = line.match(/^(?:typedef\s+)?(struct|enum|class|namespace)\s+([A-Za-z_]\w*)/))) {
          pushSymbol(symbols, seen, `${m[1]} ${m[2]}`);
        } else if (
          (m = line.match(
            /^(?:static\s+|inline\s+|extern\s+|const\s+)*[A-Za-z_][\w:*&<>\s]{1,40}\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*\{?$/,
          )) &&
          !/^(?:if|for|while|switch|return|else)\b/.test(line)
        ) {
          pushSymbol(symbols, seen, `fn ${m[1]}`);
        }
        break;
      }
      case 'md': {
        const m = line.match(/^(#{1,2})\s+(.+)$/);
        if (m) {
          pushSymbol(symbols, seen, `${m[1]} ${m[2].trim()}`);
        }
        break;
      }
    }
  }

  return symbols;
}

/** 从提示词与附件路径提取用于相关性加权的小写词元。 */
function extractQueryTokens(
  prompt?: string,
  attachmentPaths?: readonly string[],
): {
  tokens: string[];
  attachmentSuffixes: string[];
} {
  const tokenSet = new Set<string>();
  const addFrom = (raw: string) => {
    // 先拆驼峰再按非字母数字/中文切分
    const splitCamel = raw.replace(/([a-z])([A-Z])/g, '$1 $2');
    for (const part of splitCamel.toLowerCase().split(/[^a-z0-9\u4e00-\u9fff]+/)) {
      if (part.length >= 2 && part.length <= 48) tokenSet.add(part);
    }
  };

  if (prompt) addFrom(prompt);
  const attachmentSuffixes: string[] = [];
  for (const p of attachmentPaths ?? []) {
    const norm = p.replace(/\\/g, '/').toLowerCase().trim();
    if (!norm) continue;
    attachmentSuffixes.push(norm);
    addFrom(path.basename(norm));
  }
  return { tokens: [...tokenSet].slice(0, 40), attachmentSuffixes };
}

const ENTRY_BASENAME_RE =
  /^(index|main|app|server|extension|protocol|cli|mod|lib|__init__)\.[a-z]+$/i;

function scoreEntry(
  entry: RepoFileEntry,
  tokens: readonly string[],
  attachmentSuffixes: readonly string[],
): number {
  let score = 0;
  const relLower = entry.relPath.toLowerCase();
  const baseLower = path.posix.basename(relLower);

  for (const att of attachmentSuffixes) {
    if (att === relLower || att.endsWith('/' + relLower)) {
      score += 120;
      break;
    }
  }

  if (tokens.length > 0) {
    const symLower = entry.symbols.join(' ').toLowerCase();
    for (const tok of tokens) {
      if (baseLower.includes(tok)) score += 18;
      else if (relLower.includes(tok)) score += 12;
      if (symLower && symLower.includes(tok)) score += 8;
    }
  }

  const depth = relLower.split('/').length - 1;
  score += Math.max(0, 6 - depth);
  if (ENTRY_BASENAME_RE.test(baseLower)) score += 5;
  // 源码优先于文档
  if (entry.language === 'md') score -= 4;
  // 测试文件在未显式提及 test 时稍降权，把首屏预算留给实现文件
  if (/\.(test|spec)\.[a-z]+$/i.test(baseLower) && !tokens.includes('test')) score -= 6;
  return score;
}

function pathKey(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

/** 截断提示行预留字符数，保证最终输出严格不超过 maxChars。 */
const TRUNCATION_NOTE_RESERVE = 76;

/**
 * 工作区增量代码库索引器（每个 daemon 实例持有一份）。
 *
 * 线程/并发安全说明：单进程事件循环内可能并发调用 `build`，缓存按单文件原子写入，
 * 不会产生损坏状态；目录扫描使用异步 `readdir` + `realpath`，不阻塞心跳与流式输出。
 */
export class RepoMapIndex {
  private readonly rawRoots: readonly string[];
  private readonly cache = new Map<string, CachedFileSymbols>();

  constructor(roots: readonly string[]) {
    this.rawRoots = roots.filter(Boolean);
  }

  /** 清空内存缓存（测试或重置用）。 */
  clearCache(): void {
    this.cache.clear();
  }

  /** 当前缓存条目数（可观测性 / 单测断言用）。 */
  get cacheSize(): number {
    return this.cache.size;
  }

  async build(opts: RepoMapBuildOptions = {}): Promise<RepoMapSnapshot | undefined> {
    if (this.rawRoots.length === 0) return undefined;
    const startedAt = Date.now();
    const rawMaxChars =
      typeof opts.maxChars === 'number' && Number.isFinite(opts.maxChars)
        ? opts.maxChars
        : DEFAULT_REPO_MAP_MAX_CHARS;
    const rawMaxFiles =
      typeof opts.maxFiles === 'number' && Number.isFinite(opts.maxFiles)
        ? opts.maxFiles
        : MAX_REPO_MAP_FILES;
    const rawTimeBudget =
      typeof opts.timeBudgetMs === 'number' && Number.isFinite(opts.timeBudgetMs)
        ? opts.timeBudgetMs
        : REPO_MAP_TIME_BUDGET_MS;
    const maxChars = Math.max(400, Math.min(16_000, Math.floor(rawMaxChars)));
    const maxFiles = Math.max(1, Math.min(2_000, Math.floor(rawMaxFiles)));
    const timeBudgetMs = Math.max(20, Math.floor(rawTimeBudget));
    const deadline = startedAt + timeBudgetMs;

    // 统一用 fs.promises.realpath 规范化根路径，避免 Windows 8.3 短名与长名比对失配
    const canonRoots: string[] = [];
    for (const r of this.rawRoots) {
      try {
        canonRoots.push(await fs.promises.realpath(r));
      } catch (err) {
        // diffsonar-ignore: 单个工作区根失效（已删除或无权限）时跳过，不阻断其余根的索引
        void err;
      }
    }
    if (canonRoots.length === 0) return undefined;

    // allowedDirs 语义与 tools.ts#resolveTarget 保持严格一致：非空时为「workspaceRoots ∩ allowedDirs」交集白名单
    const hasAllowedRestriction = Array.isArray(opts.allowedDirs) && opts.allowedDirs.length > 0;
    const canonAllowed: string[] = [];
    if (hasAllowedRestriction) {
      for (const dir of opts.allowedDirs!) {
        try {
          canonAllowed.push(await fs.promises.realpath(dir));
        } catch (err) {
          // diffsonar-ignore: 无效的 allowedDir 条目跳过；若最终为空则按 fail-closed 拒绝
          void err;
        }
      }
    }
    const isAllowedPath = (realTarget: string): boolean => {
      if (!hasAllowedRestriction) return true;
      return canonAllowed.some((allowed) => isPathInside(allowed, realTarget));
    };

    // 解析扫描起点列表：缺省扫全部工作区根（受 allowedDirs 交集约束）；提供 subpath 时校验路径边界后聚焦该目录
    const scanTargets: Array<{
      rootIndex: number;
      rootCanon: string;
      rootLabel: string;
      startDir: string;
    }> = [];
    const subpath = opts.subpath?.trim();
    if (subpath) {
      const candidate = path.isAbsolute(subpath) ? subpath : path.resolve(canonRoots[0], subpath);
      // 先经 assertPathInsideAny 守卫：拒绝 `..` 越界、符号链接逃逸、Windows ADS/设备名
      const verified = assertPathInsideAny(canonRoots, candidate);
      const realStart = await fs.promises.realpath(verified.resolved);
      if (!isAllowedPath(realStart)) {
        throw new PathError(`路径越界：${subpath} 不在 allowedDirs 内`);
      }
      const rootIdx = canonRoots.findIndex((r) => isPathInside(r, realStart));
      if (rootIdx < 0) {
        throw new PathError(`路径越界：${subpath} 不在工作区内`);
      }
      const rootCanon = canonRoots[rootIdx];
      // 若目标是单个文件，也允许直接索引该文件
      const st = await fs.promises.stat(realStart);
      if (st.isFile()) {
        const entry = this.indexSingleFile(realStart, rootCanon, rootIdx, path.basename(rootCanon));
        if (!entry) return undefined;
        const durationMs = Date.now() - startedAt;
        const line = this.formatLine(entry.entry, canonRoots.length > 1);
        const section = `## 文件符号摘要：${subpath.replace(/\\/g, '/')}\n${line}`;
        return {
          section,
          totalIndexed: 1,
          shownFiles: 1,
          omittedFiles: 0,
          cacheHits: entry.cacheHit ? 1 : 0,
          reparsed: entry.cacheHit ? 0 : 1,
          chars: section.length,
          truncated: false,
          durationMs,
        };
      }
      scanTargets.push({
        rootIndex: rootIdx,
        rootCanon,
        rootLabel: path.basename(rootCanon) || `root-${rootIdx}`,
        startDir: realStart,
      });
    } else if (hasAllowedRestriction) {
      // 非空 allowedDirs 声明但无任何有效路径时 fail-closed，不泄漏工作区内容
      if (canonAllowed.length === 0) return undefined;
      const seenTargets = new Set<string>();
      for (let rootIndex = 0; rootIndex < canonRoots.length; rootIndex++) {
        const rootCanon = canonRoots[rootIndex];
        const rootLabel = path.basename(rootCanon) || `root-${rootIndex}`;
        for (const allowedCanon of canonAllowed) {
          let startDir: string | undefined;
          if (isPathInside(rootCanon, allowedCanon)) {
            startDir = allowedCanon;
          } else if (isPathInside(allowedCanon, rootCanon)) {
            startDir = rootCanon;
          }
          if (!startDir) continue;
          const key = pathKey(startDir);
          if (seenTargets.has(key)) continue;
          seenTargets.add(key);
          scanTargets.push({ rootIndex, rootCanon, rootLabel, startDir });
        }
      }
      if (scanTargets.length === 0) return undefined;
    } else {
      canonRoots.forEach((rootCanon, rootIndex) => {
        scanTargets.push({
          rootIndex,
          rootCanon,
          rootLabel: path.basename(rootCanon) || `root-${rootIndex}`,
          startDir: rootCanon,
        });
      });
    }

    const entries: RepoFileEntry[] = [];
    const seenAbs = new Set<string>();
    const visitedDirs = new Set<string>();
    let inspectedDirEntries = 0;
    let scanTruncated = false;
    let cacheHits = 0;
    let reparsed = 0;

    const walk = async (
      dir: string,
      rootCanon: string,
      rootIndex: number,
      rootLabel: string,
      depth: number,
    ): Promise<void> => {
      if (
        entries.length >= maxFiles ||
        inspectedDirEntries >= MAX_SCAN_ENTRIES ||
        Date.now() > deadline
      ) {
        scanTruncated = true;
        return;
      }
      if (depth > MAX_SCAN_DEPTH) {
        scanTruncated = true;
        return;
      }

      let realDir: string;
      try {
        realDir = await fs.promises.realpath(dir);
      } catch {
        return;
      }
      if (!isPathInside(rootCanon, realDir) || !isAllowedPath(realDir)) return;
      const dirKey = pathKey(realDir);
      if (visitedDirs.has(dirKey)) return;
      visitedDirs.add(dirKey);

      let dirents: fs.Dirent[];
      try {
        dirents = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      // 按名称排序，确保扫描顺序与截断结果在跨平台下确定
      dirents.sort((a, b) => a.name.localeCompare(b.name));

      for (const d of dirents) {
        if (
          entries.length >= maxFiles ||
          inspectedDirEntries >= MAX_SCAN_ENTRIES ||
          Date.now() > deadline
        ) {
          scanTruncated = true;
          return;
        }
        inspectedDirEntries++;
        if (REPO_MAP_IGNORED_DIRS.has(d.name)) continue;

        const full = path.join(dir, d.name);
        if (hasWindowsAds(full) || hasWindowsDosDevice(full)) continue;

        if (d.isDirectory()) {
          await walk(full, rootCanon, rootIndex, rootLabel, depth + 1);
          continue;
        }

        // 文件或符号链接：均经 realpath 检查，拒绝逃逸到工作区外或 allowedDirs 外
        if (d.isFile() || d.isSymbolicLink()) {
          let realFile: string;
          try {
            realFile = await fs.promises.realpath(full);
          } catch {
            continue;
          }
          if (!isPathInside(rootCanon, realFile) || !isAllowedPath(realFile)) continue;
          let st: fs.Stats;
          try {
            st = await fs.promises.stat(realFile);
          } catch {
            continue;
          }
          if (st.isDirectory()) {
            await walk(realFile, rootCanon, rootIndex, rootLabel, depth + 1);
            continue;
          }
          if (!st.isFile() || st.size === 0) continue;

          const lang = detectSourceLanguage(realFile);
          if (!lang) continue;

          const fileKey = pathKey(realFile);
          if (seenAbs.has(fileKey)) continue;
          seenAbs.add(fileKey);

          const indexed = this.extractOrCache(realFile, st, lang);
          if (!indexed) continue;
          if (indexed.cacheHit) cacheHits++;
          else reparsed++;

          const relPath = path.relative(rootCanon, realFile).replace(/\\/g, '/');
          entries.push({
            rootIndex,
            rootLabel,
            relPath,
            absPath: realFile,
            mtimeMs: st.mtimeMs,
            size: st.size,
            language: lang,
            symbols: indexed.symbols,
          });
        }
      }
    };

    for (const target of scanTargets) {
      await walk(target.startDir, target.rootCanon, target.rootIndex, target.rootLabel, 0);
      if (scanTruncated) break;
    }

    // 仅在全量完整扫描且无 allowedDirs 限制时清理已删除文件的旧缓存，避免子目录/受限查询误清缓存
    if (!subpath && !scanTruncated && !hasAllowedRestriction) {
      for (const cachedKey of this.cache.keys()) {
        if (!seenAbs.has(cachedKey)) this.cache.delete(cachedKey);
      }
    }

    if (entries.length === 0) return undefined;

    const { tokens, attachmentSuffixes } = extractQueryTokens(opts.prompt, opts.attachmentPaths);
    const scored = entries.map((entry) => ({
      entry,
      score: scoreEntry(entry, tokens, attachmentSuffixes),
    }));
    scored.sort(
      (a, b) =>
        b.score - a.score ||
        a.entry.rootIndex - b.entry.rootIndex ||
        a.entry.relPath.localeCompare(b.entry.relPath),
    );

    const multiRoot = canonRoots.length > 1;
    const header = subpath
      ? `## 子目录代码结构地图：${subpath.replace(/\\/g, '/')}（共 ${entries.length} 个源码文件）`
      : `## 代码库结构地图（共 ${entries.length} 个源码文件）`;

    const lines: string[] = [header];
    let usedChars = header.length;
    let shownFiles = 0;

    for (let i = 0; i < scored.length; i++) {
      const { entry } = scored[i];
      const line = this.formatLine(entry, multiRoot);
      const hasMoreAfter = i < scored.length - 1;
      // 若后面还有文件或已触发扫描截断，为末尾提示预留空间，保证最终字符数严格不超过 maxChars
      const reserve = hasMoreAfter || scanTruncated ? TRUNCATION_NOTE_RESERVE : 0;
      if (shownFiles > 0 && usedChars + 1 + line.length + reserve > maxChars) {
        break;
      }
      lines.push(line);
      usedChars += 1 + line.length;
      shownFiles++;
    }

    const omittedFiles = entries.length - shownFiles;
    const truncated = scanTruncated || omittedFiles > 0;
    if (truncated) {
      const note =
        omittedFiles > 0
          ? `（其余 ${omittedFiles} 个文件已按预算省略${scanTruncated ? '，且扫描已达上限' : ''}；查看指定目录可调用 repo_map 工具）`
          : '（扫描已达上限，部分深层文件未纳入；查看指定目录可调用 repo_map 工具）';
      lines.push(note);
    }

    const section = lines.join('\n');
    return {
      section,
      totalIndexed: entries.length,
      shownFiles,
      omittedFiles,
      cacheHits,
      reparsed,
      chars: section.length,
      truncated,
      durationMs: Date.now() - startedAt,
    };
  }

  private indexSingleFile(
    realFile: string,
    rootCanon: string,
    rootIndex: number,
    rootLabel: string,
  ): { entry: RepoFileEntry; cacheHit: boolean } | undefined {
    const lang = detectSourceLanguage(realFile);
    if (!lang) return undefined;
    const st = fs.statSync(realFile);
    if (!st.isFile() || st.size === 0) return undefined;
    const indexed = this.extractOrCache(realFile, st, lang);
    if (!indexed) return undefined;
    return {
      cacheHit: indexed.cacheHit,
      entry: {
        rootIndex,
        rootLabel,
        relPath: path.relative(rootCanon, realFile).replace(/\\/g, '/'),
        absPath: realFile,
        mtimeMs: st.mtimeMs,
        size: st.size,
        language: lang,
        symbols: indexed.symbols,
      },
    };
  }

  private extractOrCache(
    realFile: string,
    st: fs.Stats,
    lang: RepoLanguage,
  ): { symbols: string[]; cacheHit: boolean } | undefined {
    const key = pathKey(realFile);
    const cached = this.cache.get(key);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return { symbols: cached.symbols, cacheHit: true };
    }
    let read;
    try {
      read = readTextCapped(realFile, MAX_REPO_MAP_FILE_BYTES);
    } catch {
      return undefined;
    }
    // 含 NUL 字节视为二进制文件，跳过不索引
    if (read.content.includes('\u0000')) return undefined;
    const symbols = extractFileSymbols(read.content, lang);
    this.cache.set(key, {
      mtimeMs: st.mtimeMs,
      size: st.size,
      language: lang,
      symbols,
    });
    return { symbols, cacheHit: false };
  }

  private formatLine(entry: RepoFileEntry, multiRoot: boolean): string {
    const displayPath = multiRoot ? `[${entry.rootLabel}] ${entry.relPath}` : entry.relPath;
    return entry.symbols.length > 0
      ? `- ${displayPath}: ${entry.symbols.join(', ')}`
      : `- ${displayPath}`;
  }
}

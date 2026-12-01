/**
 * `apply_patch` 多块原子编辑与失配诊断引擎。
 *
 * - 支持单块 `{ search, replace, replaceAll? }` 与多块 `{ edits }` 统一归一化；
 * - 多块按序作用于工作副本，任意一块校验或匹配失败均整体原子回滚（不产出半截内容）；
 * - 优先原样精确匹配；未命中时尝试统一 `\n` 换行符匹配并保留原文件主换行符还原写回；
 * - 重复命中（且未显式开启 `replaceAll: true`）返回全部 1-based 命中行号；
 * - 失配时定位最接近行并输出 ±2 行上下文诊断片段（<= 600 字符）。
 */

export interface PatchEdit {
  search: string;
  replace: string;
  replaceAll?: boolean;
}

export type MultiPatchResult =
  | {
      ok: true;
      content: string;
      /** 成功应用的 edit 块数量 */
      appliedCount: number;
      /** 是否通过统一换行符兼容路径完成匹配与写回 */
      normalizedLineEndings: boolean;
    }
  | {
      ok: false;
      error: string;
      /** 失败的 edit 块索引（0-based） */
      failedIndex: number;
      /** 失配时最接近的行号（1-based） */
      closestLine?: number;
      /** 失配时带行号的 ±2 行上下文片段（总长 <= 600 字符） */
      closestSnippet?: string;
    };

export type NormalizePatchEditsResult =
  { ok: true; edits: PatchEdit[] } | { ok: false; error: string };

const MAX_SNIPPET_LENGTH = 600;
const CONTEXT_RADIUS = 2;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateSingleEdit(
  raw: Record<string, unknown>,
  label: string,
): { ok: true; edit: PatchEdit } | { ok: false; error: string } {
  if (typeof raw.search !== 'string' || raw.search.length === 0) {
    return { ok: false, error: `${label} 的 search 必须为非空字符串` };
  }
  if (typeof raw.replace !== 'string') {
    return { ok: false, error: `${label} 的 replace 必须为字符串` };
  }
  if (raw.replaceAll !== undefined && typeof raw.replaceAll !== 'boolean') {
    return { ok: false, error: `${label} 的 replaceAll 必须为布尔值` };
  }
  const edit: PatchEdit = {
    search: raw.search,
    replace: raw.replace,
  };
  if (raw.replaceAll !== undefined) {
    edit.replaceAll = raw.replaceAll;
  }
  return { ok: true, edit };
}

/**
 * 将 `apply_patch` 工具入参归一化为 `PatchEdit[]`，向后兼容单块与多块格式。
 */
export function normalizePatchEdits(input: Record<string, unknown>): NormalizePatchEditsResult {
  if (!isPlainObject(input)) {
    return { ok: false, error: 'apply_patch 参数必须是对象' };
  }

  if (input.edits !== undefined) {
    if (!Array.isArray(input.edits) || input.edits.length === 0) {
      return { ok: false, error: 'edits 必须是非空数组' };
    }
    const edits: PatchEdit[] = [];
    for (let i = 0; i < input.edits.length; i++) {
      const item = input.edits[i];
      const label = `第 ${i + 1} 个 edit (edits[${i}])`;
      if (!isPlainObject(item)) {
        return { ok: false, error: `${label} 必须是对象` };
      }
      const checked = validateSingleEdit(item, label);
      if (!checked.ok) {
        return checked;
      }
      edits.push(checked.edit);
    }
    return { ok: true, edits };
  }

  const single = validateSingleEdit(input, 'apply_patch');
  if (!single.ok) {
    return single;
  }
  return { ok: true, edits: [single.edit] };
}

/** 检测文本主换行符（`\r\n` 数量严格大于独立 `\n` 时判定为 `\r\n`）。 */
function detectDominantLineEnding(text: string): '\r\n' | '\n' {
  let crlfCount = 0;
  let lfOnlyCount = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') {
      if (i > 0 && text[i - 1] === '\r') {
        crlfCount++;
      } else {
        lfOnlyCount++;
      }
    }
  }
  return crlfCount > lfOnlyCount ? '\r\n' : '\n';
}

function normalizeToLf(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

function restoreLineEnding(lfText: string, eol: '\r\n' | '\n'): string {
  return eol === '\r\n' ? lfText.replace(/\n/g, '\r\n') : lfText;
}

/** 找出 `needle` 在 `haystack` 中所有非重叠出现位置。 */
function findAllMatchIndices(haystack: string, needle: string): number[] {
  const indices: number[] = [];
  let pos = 0;
  while (pos <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    indices.push(idx);
    pos = idx + needle.length;
  }
  return indices;
}

/** 计算字符偏移对应的 1-based 行号。 */
function offsetToLineNumber(text: string, offset: number): number {
  let line = 1;
  const limit = Math.min(offset, text.length);
  for (let i = 0; i < limit; i++) {
    if (text[i] === '\n') line++;
  }
  return line;
}

/** 剥除首尾空白行，返回保留内部相对结构的行数组。 */
function trimEdgeBlankLines(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === '') start++;
  while (end > start && lines[end - 1].trim() === '') end--;
  return lines.slice(start, end);
}

/** 基于字符二元组 Dice 系数计算两段文本相似度（用于整行均未精确命中时的兜底定位）。 */
function bigramSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) {
    return a.includes(b) || b.includes(a) ? 0.5 : 0;
  }
  const bigramsA = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    bigramsA.set(bg, (bigramsA.get(bg) ?? 0) + 1);
  }
  let overlap = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const count = bigramsA.get(bg) ?? 0;
    if (count > 0) {
      overlap++;
      bigramsA.set(bg, count - 1);
    }
  }
  return (2 * overlap) / (a.length - 1 + (b.length - 1));
}

function buildLineCountMap(lines: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of lines) {
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return counts;
}

function formatSnippet(fileLines: string[], closestLine: number): string {
  const startLine = Math.max(1, closestLine - CONTEXT_RADIUS);
  const endLine = Math.min(fileLines.length, closestLine + CONTEXT_RADIUS);
  const lineWidth = String(endLine).length;

  const entries: Array<{ prefix: string; text: string }> = [];
  for (let ln = startLine; ln <= endLine; ln++) {
    entries.push({
      prefix: `${String(ln).padStart(lineWidth)} | `,
      text: fileLines[ln - 1],
    });
  }

  const raw = entries.map((e) => `${e.prefix}${e.text}`).join('\n');
  if (raw.length <= MAX_SNIPPET_LENGTH) {
    return raw;
  }

  // 超长时按行均摊配额，确保 closestLine 自身与上下文行号骨架不被尾部整段裁掉
  const newlineCost = entries.length - 1;
  const prefixCost = entries.reduce((sum, e) => sum + e.prefix.length, 0);
  const availableText = Math.max(
    entries.length * 10,
    MAX_SNIPPET_LENGTH - newlineCost - prefixCost,
  );
  const perLineMax = Math.max(8, Math.floor(availableText / entries.length));

  const compact = entries
    .map((e) => {
      if (e.text.length <= perLineMax) {
        return `${e.prefix}${e.text}`;
      }
      const cut = Math.max(1, perLineMax - 3);
      return `${e.prefix}${e.text.slice(0, cut)}...`;
    })
    .join('\n');

  if (compact.length <= MAX_SNIPPET_LENGTH) {
    return compact;
  }
  return `${compact.slice(0, MAX_SNIPPET_LENGTH - 3)}...`;
}

/** 定位与 `search` 最接近的 1-based 行号并生成 ±2 行带行号片段。 */
function findClosestLocation(
  current: string,
  search: string,
): { closestLine: number; closestSnippet: string } {
  const lfCurrent = normalizeToLf(current);
  const fileLines = lfCurrent.split('\n');
  const trimmedFileLines = fileLines.map((l) => l.trim());

  const rawSearchLines = normalizeToLf(search).split('\n');
  const strippedSearch = trimEdgeBlankLines(rawSearchLines);
  const effectiveSearch = strippedSearch.length > 0 ? strippedSearch : rawSearchLines;
  const trimmedSearch = effectiveSearch.map((l) => l.trim());
  const nonEmptySearch = trimmedSearch.filter((l) => l.length > 0);
  const searchTarget = nonEmptySearch.length > 0 ? nonEmptySearch : trimmedSearch;

  const searchBag = buildLineCountMap(searchTarget);
  const windowSize = Math.max(trimmedSearch.length, 1);

  let bestIdx = 0;
  let bestScore = 0;

  for (let i = 0; i < trimmedFileLines.length; i++) {
    const windowEnd = Math.min(trimmedFileLines.length, i + windowSize);
    const remaining = new Map(searchBag);
    let bagMatches = 0;
    let posMatches = 0;

    for (let j = i; j < windowEnd; j++) {
      const line = trimmedFileLines[j];
      const left = remaining.get(line) ?? 0;
      if (left > 0 && (line.length > 0 || nonEmptySearch.length === 0)) {
        bagMatches++;
        remaining.set(line, left - 1);
      }
      const searchOffset = j - i;
      if (
        searchOffset < trimmedSearch.length &&
        trimmedSearch[searchOffset] === line &&
        (line.length > 0 || nonEmptySearch.length === 0)
      ) {
        posMatches++;
      }
    }

    const score = bagMatches * 2 + posMatches;
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }

  // 若没有任何去空白整行精确重合，用二元组相似度找最接近特征行并回推块起始行
  if (bestScore === 0) {
    let anchorOffset = 0;
    let anchorLine = searchTarget[0] ?? '';
    for (let k = 1; k < searchTarget.length; k++) {
      if (searchTarget[k].length > anchorLine.length) {
        anchorLine = searchTarget[k];
        anchorOffset = k;
      }
    }
    let bestSim = 0;
    for (let i = 0; i < trimmedFileLines.length; i++) {
      const sim = bigramSimilarity(trimmedFileLines[i], anchorLine);
      if (sim > bestSim) {
        bestSim = sim;
        bestIdx = Math.max(0, i - anchorOffset);
      }
    }
  }

  const closestLine = bestIdx + 1;
  return {
    closestLine,
    closestSnippet: formatSnippet(fileLines, closestLine),
  };
}

function buildDuplicateMatchError(editIndex: number, text: string, indices: number[]): string {
  const lines = indices.map((idx) => offsetToLineNumber(text, idx));
  return (
    `第 ${editIndex + 1} 个 edit 命中了 ${indices.length} 处` +
    `（起始行号: ${lines.join(', ')}），请补充更多上下文使其唯一，或传入 replaceAll: true`
  );
}

/**
 * 在文本副本上按顺序原子应用多个替换块。
 *
 * 任意一块校验失败、失配或重复命中（未设 `replaceAll: true`）时整体失败，
 * 返回失败块索引及失配诊断信息，绝不产出半截结果。
 */
export function applyMultiPatch(source: string, edits: PatchEdit[]): MultiPatchResult {
  if (!Array.isArray(edits) || edits.length === 0) {
    return {
      ok: false,
      error: 'edits 不能为空数组',
      failedIndex: 0,
    };
  }

  const dominantEol = detectDominantLineEnding(source);
  let current = source;
  let normalizedLineEndings = false;

  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i];
    if (!edit || typeof edit.search !== 'string' || edit.search.length === 0) {
      return {
        ok: false,
        error: `第 ${i + 1} 个 edit (edits[${i}]) 的 search 必须为非空字符串`,
        failedIndex: i,
      };
    }
    if (typeof edit.replace !== 'string') {
      return {
        ok: false,
        error: `第 ${i + 1} 个 edit (edits[${i}]) 的 replace 必须为字符串`,
        failedIndex: i,
      };
    }

    const exactMatches = findAllMatchIndices(current, edit.search);
    if (exactMatches.length > 0) {
      if (exactMatches.length > 1 && edit.replaceAll !== true) {
        return {
          ok: false,
          error: buildDuplicateMatchError(i, current, exactMatches),
          failedIndex: i,
        };
      }
      if (exactMatches.length === 1) {
        const idx = exactMatches[0];
        current = current.slice(0, idx) + edit.replace + current.slice(idx + edit.search.length);
      } else {
        current = current.split(edit.search).join(edit.replace);
      }
      continue;
    }

    // 原样未命中：尝试统一换行符为 \n 后匹配，并在替换后还原原文件主换行符
    const lfCurrent = normalizeToLf(current);
    const lfSearch = normalizeToLf(edit.search);
    const lfMatches = findAllMatchIndices(lfCurrent, lfSearch);

    if (lfMatches.length === 0) {
      const diagnostic = findClosestLocation(current, edit.search);
      return {
        ok: false,
        error:
          `第 ${i + 1} 个 edit 的 search 未在文件中找到` +
          `（最接近第 ${diagnostic.closestLine} 行）`,
        failedIndex: i,
        closestLine: diagnostic.closestLine,
        closestSnippet: diagnostic.closestSnippet,
      };
    }

    if (lfMatches.length > 1 && edit.replaceAll !== true) {
      return {
        ok: false,
        error: buildDuplicateMatchError(i, lfCurrent, lfMatches),
        failedIndex: i,
      };
    }

    const lfReplace = normalizeToLf(edit.replace);
    const replacedLf =
      lfMatches.length === 1
        ? lfCurrent.slice(0, lfMatches[0]) +
          lfReplace +
          lfCurrent.slice(lfMatches[0] + lfSearch.length)
        : lfCurrent.split(lfSearch).join(lfReplace);

    current = restoreLineEnding(replacedLf, dominantEol);
    normalizedLineEndings = true;
  }

  return {
    ok: true,
    content: current,
    appliedCount: edits.length,
    normalizedLineEndings,
  };
}

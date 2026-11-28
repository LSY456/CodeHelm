/**
 * `@` 上下文引用纯逻辑（输入框补全触发 + 候选项过滤排序 + 载荷校验）。
 *
 * 扩展侧（候选项构建 / 附件解析）与 webview 侧（输入框触发 / 键盘选择）共用本模块，
 * 零 vscode / node 依赖，可独立单测。
 */

export type MentionKind = 'file' | 'problems' | 'git';

export interface MentionItem {
  /** 唯一标识：文件为其相对路径（或绝对 fsPath），虚拟项为 `@problems` / `@git` */
  id: string;
  kind: MentionKind;
  /** 简短展示名（如 `extension.ts` / `problems` / `git`） */
  label: string;
  /** 次级说明（如 `src/extension.ts` 或 `当前工作区 3 条诊断`） */
  detail?: string;
  /** 仅 `kind === 'file'`：工作区内的文件系统路径 */
  path?: string;
}

export interface MentionTrigger {
  /** `@` 在输入框文本中的起始偏移（含 `@`） */
  start: number;
  /** 当前光标偏移（触发串的结束位置） */
  end: number;
  /** `@` 之后的检索词（不含 `@`） */
  query: string;
}

/** 每次发送最多允许手动附加的 `@` 引用条数，防止误选几十个文件挤爆上下文。 */
export const MAX_MENTIONS_PER_MESSAGE = 8;

/**
 * 检查光标位置是否处于 `@` 引用触发态。
 *
 * 规则：
 *  - `@` 必须位于行首、空白字符或中文标点之后（避免把邮箱 `a@b.com` 误判为引用）；
 *  - `@` 与光标之间不得包含空白字符或换行。
 */
export function extractMentionTrigger(text: string, caret: number): MentionTrigger | null {
  if (typeof text !== 'string') return null;
  const pos = Math.max(0, Math.min(text.length, Math.floor(caret)));
  const before = text.slice(0, pos);
  const at = before.lastIndexOf('@');
  if (at < 0) return null;

  // 前一个字符存在时，必须是空白或常见中文分隔标点，避免邮箱地址误触发
  if (at > 0) {
    const prev = before[at - 1];
    if (!/[\s,，。；;：:（(【[]/.test(prev)) return null;
  }

  const query = before.slice(at + 1);
  if (/[\s@]/.test(query)) return null;
  return { start: at, end: pos, query };
}

/**
 * 选中某个引用后，移除输入框里的 `@query` 触发片段（引用本身改由 chip 展示）。
 * 返回新文本与新光标位置。
 */
export function stripMentionTrigger(
  text: string,
  trigger: MentionTrigger,
): { text: string; caret: number } {
  const head = text.slice(0, trigger.start);
  const tail = text.slice(trigger.end);
  // 若前后各有一个空格，折叠掉多余的一个，避免留出双空格
  const next = head.endsWith(' ') && tail.startsWith(' ') ? head + tail.slice(1) : head + tail;
  return { text: next, caret: trigger.start };
}

/**
 * 校验并清洗来自 webview 的 mentions 列表（防御不可信输入、去重、限额）。
 */
export function sanitizeMentions(raw: unknown): MentionItem[] {
  if (!Array.isArray(raw)) return [];
  const out: MentionItem[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const kind = rec.kind;
    if (kind !== 'file' && kind !== 'problems' && kind !== 'git') continue;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const label = typeof rec.label === 'string' ? rec.label.trim() : '';
    if (!id || !label) continue;
    if (kind === 'file' && (typeof rec.path !== 'string' || !rec.path.trim())) continue;
    const key = `${kind}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id,
      kind,
      label,
      ...(typeof rec.detail === 'string' && rec.detail.trim() ? { detail: rec.detail.trim() } : {}),
      ...(kind === 'file' ? { path: String(rec.path).trim() } : {}),
    });
    if (out.length >= MAX_MENTIONS_PER_MESSAGE) break;
  }
  return out;
}

/**
 * 过滤并排序 `@` 候选项：内置虚拟项（problems / git）与工作区文件按相关度排序。
 */
export function filterMentionItems(
  items: readonly MentionItem[],
  query: string,
  limit = 16,
): MentionItem[] {
  const q = (query ?? '').trim().toLowerCase();
  if (!q) return items.slice(0, limit);

  const scored: { item: MentionItem; score: number }[] = [];
  for (const item of items) {
    const label = item.label.toLowerCase();
    const detail = (item.detail ?? '').toLowerCase();
    const id = item.id.toLowerCase();

    let score = -1;
    if (label === q || id === `@${q}`) score = 100;
    else if (label.startsWith(q)) score = 80;
    else if (label.includes(q)) score = 60;
    else if (detail.includes(q)) score = 40;
    else if (item.kind === 'problems' && ('报错诊断错误'.includes(q) || 'errors'.startsWith(q))) {
      score = 75;
    } else if (item.kind === 'git' && ('改动差异'.includes(q) || 'diff'.startsWith(q))) {
      score = 75;
    }

    if (score > 0) {
      // 同分下：虚拟项优先、路径更短优先
      const bonus = item.kind !== 'file' ? 5 : Math.max(0, 4 - Math.floor(detail.length / 25));
      scored.push({ item, score: score + bonus });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.item.label.localeCompare(b.item.label));
  return scored.slice(0, limit).map((s) => s.item);
}

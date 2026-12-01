/**
 * `/` 斜杠命令纯函数模块（无 DOM / VS Code 依赖，可独立单测）。
 *
 * 约定：
 *  - 仅在输入框以 `/` 开头、光标位于首个空白分隔之前且无换行时触发补全；
 *  - 发送拦截仅匹配已注册的 7 条命令，未注册前缀（如 `/usr/bin`）按普通消息发出。
 */

/** @typedef {{ name: string, argHint: string, description: string }} SlashCommandDef */

/** @type {readonly SlashCommandDef[]} */
export const SLASH_COMMANDS = Object.freeze([
  { name: '/plan', argHint: '[任务]', description: '切换到计划模式，或以单轮计划模式发送任务' },
  { name: '/dev', argHint: '[任务]', description: '切换到开发模式，或以单轮开发模式发送任务' },
  { name: '/compact', argHint: '', description: '立即压缩当前会话上下文' },
  { name: '/clear', argHint: '', description: '清空当前对话并新建会话' },
  { name: '/rollback', argHint: '', description: '回滚本次会话改动的文件' },
  { name: '/rules', argHint: '', description: '查看当前生效的规则与工作区配置' },
  { name: '/export', argHint: '', description: '导出当前会话历史为 Markdown' },
]);

/**
 * 提取输入框光标处的 `/` 命令补全触发态。
 *
 * 仅当文本以 `/` 开头、光标在首个空白分隔之前且无换行时返回 `{ query, start: 0, end }`，否则 `null`。
 *
 * @param {string} text
 * @param {number} [cursor]
 * @returns {{ query: string, start: number, end: number } | null}
 */
export function extractSlashTrigger(text, cursor) {
  if (typeof text !== 'string' || !text.startsWith('/')) return null;
  if (/[\r\n]/.test(text)) return null;
  const rawPos = typeof cursor === 'number' && Number.isFinite(cursor) ? cursor : text.length;
  const end = Math.max(0, Math.min(text.length, Math.floor(rawPos)));
  if (end < 1) return null;
  const before = text.slice(0, end);
  if (/\s/.test(before)) return null;
  return { query: before.slice(1), start: 0, end };
}

/**
 * 根据检索词过滤并排序斜杠命令候选项。
 *
 * @param {string} [query]
 * @returns {SlashCommandDef[]}
 */
export function filterSlashCommands(query) {
  const q = String(query == null ? '' : query)
    .trim()
    .toLowerCase()
    .replace(/^\/+/, '');
  if (!q) return SLASH_COMMANDS.slice();

  /** @type {Array<{ item: SlashCommandDef, score: number }>} */
  const scored = [];
  for (const item of SLASH_COMMANDS) {
    const key = item.name.slice(1).toLowerCase();
    const desc = item.description.toLowerCase();
    let score = -1;
    if (key === q) score = 100;
    else if (key.startsWith(q)) score = 80;
    else if (key.includes(q)) score = 60;
    else if (desc.includes(q)) score = 40;
    if (score > 0) scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map((s) => s.item);
}

/**
 * 解析整段输入是否为已注册的斜杠命令。
 *
 * 仅匹配 `SLASH_COMMANDS` 中已注册的命令；未注册路径（如 `/etc/hosts`）返回 `null`。
 *
 * @param {string} text
 * @returns {{ command: string, args: string } | null}
 */
export function parseSlashInput(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;
  const match = /^(\/[^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;
  const name = match[1].toLowerCase();
  const found = SLASH_COMMANDS.find((c) => c.name === name);
  if (!found) return null;
  return { command: found.name, args: (match[2] || '').trim() };
}

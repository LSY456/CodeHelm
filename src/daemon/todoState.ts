/**
 * 轻量任务清单状态管理（Spec 006 / Todo List）。
 *
 * 为主 Agent 提供结构化任务进度跟踪，并在长会话上下文压缩后以紧凑 Markdown
 * 形式持久保留未完成项，避免模型在多轮检索/修改后遗忘原始子目标。
 */

export type TodoStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled';

export interface TodoItem {
  id: string;
  content: string;
  status: TodoStatus;
}

export interface TodoProgressSummary {
  total: number;
  completed: number;
  inProgress: number;
  pending: number;
  cancelled: number;
}

export type NormalizeTodosResult = { ok: true; todos: TodoItem[] } | { ok: false; error: string };

/** 任务清单最大条目数上限。 */
export const MAX_TODO_ITEMS = 30;

/** 单条任务描述最大字符数（超出时安全截断）。 */
export const MAX_TODO_CONTENT_CHARS = 200;

export const VALID_TODO_STATUSES: ReadonlySet<TodoStatus> = new Set<TodoStatus>([
  'pending',
  'in_progress',
  'completed',
  'cancelled',
]);

const STATUS_MARK: Readonly<Record<TodoStatus, string>> = {
  completed: 'x',
  in_progress: '~',
  pending: ' ',
  cancelled: '-',
};

function isTodoStatus(value: unknown): value is TodoStatus {
  return typeof value === 'string' && VALID_TODO_STATUSES.has(value as TodoStatus);
}

function normalizeContent(raw: string): string {
  const collapsed = raw.replace(/[\r\n]+/g, ' ').trim();
  if (collapsed.length <= MAX_TODO_CONTENT_CHARS) return collapsed;
  return collapsed.slice(0, MAX_TODO_CONTENT_CHARS - 1) + '…';
}

/**
 * 严格校验并规范化外部传入的 todo 列表：
 * - 必须是数组，最多 30 项；
 * - 每项必须为对象，含非空 `content`（规范化并截断至 <= 200 字符）与合法 `status`；
 * - 缺失或空白 `id` 自动生成 `t1`, `t2`, ...；重复 `id` 自动去重保证唯一性。
 */
export function normalizeTodos(raw: unknown): NormalizeTodosResult {
  if (!Array.isArray(raw)) {
    return { ok: false, error: 'todos 必须是数组' };
  }
  if (raw.length > MAX_TODO_ITEMS) {
    return {
      ok: false,
      error: `todos 数量超过上限（最多 ${MAX_TODO_ITEMS} 项，当前 ${raw.length} 项）`,
    };
  }

  const todos: TodoItem[] = [];
  const seenIds = new Set<string>();
  let autoIndex = 1;

  const nextAutoId = (): string => {
    while (seenIds.has(`t${autoIndex}`)) {
      autoIndex++;
    }
    const id = `t${autoIndex}`;
    autoIndex++;
    return id;
  };

  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return { ok: false, error: `todos[${i}] 必须是对象` };
    }
    const rec = item as Record<string, unknown>;

    if (typeof rec.content !== 'string') {
      return { ok: false, error: `todos[${i}].content 必须是字符串` };
    }
    const content = normalizeContent(rec.content);
    if (!content) {
      return { ok: false, error: `todos[${i}].content 不能为空` };
    }

    if (!isTodoStatus(rec.status)) {
      return {
        ok: false,
        error: `todos[${i}].status 非法（仅支持 pending / in_progress / completed / cancelled）`,
      };
    }

    let id: string;
    if (typeof rec.id === 'string' && rec.id.trim().length > 0) {
      const baseId = rec.id.trim();
      if (!seenIds.has(baseId)) {
        id = baseId;
      } else {
        let suffix = 2;
        while (seenIds.has(`${baseId}_${suffix}`)) {
          suffix++;
        }
        id = `${baseId}_${suffix}`;
      }
    } else {
      id = nextAutoId();
    }
    seenIds.add(id);

    todos.push({ id, content, status: rec.status });
  }

  return { ok: true, todos };
}

/** 统计任务清单各状态数量。 */
export function summarizeTodoProgress(todos: readonly TodoItem[]): TodoProgressSummary {
  let completed = 0;
  let inProgress = 0;
  let pending = 0;
  let cancelled = 0;

  for (const item of todos) {
    switch (item.status) {
      case 'completed':
        completed++;
        break;
      case 'in_progress':
        inProgress++;
        break;
      case 'pending':
        pending++;
        break;
      case 'cancelled':
        cancelled++;
        break;
    }
  }

  return {
    total: todos.length,
    completed,
    inProgress,
    pending,
    cancelled,
  };
}

/**
 * 将任务清单渲染为紧凑的 Markdown 清单（`[x]` / `[~]` / `[ ]` / `[-]`），
 * 便于上下文压缩后持久注入系统提示词或摘要中。空列表返回空字符串。
 */
export function formatTodosForPrompt(todos: readonly TodoItem[]): string {
  if (todos.length === 0) return '';
  const summary = summarizeTodoProgress(todos);
  const cancelledNote = summary.cancelled > 0 ? `，已取消 ${summary.cancelled}` : '';
  const header =
    `## 当前任务清单（已完成 ${summary.completed}/${summary.total}，` +
    `进行中 ${summary.inProgress}，待办 ${summary.pending}${cancelledNote}）`;
  const lines = todos.map((item) => `- [${STATUS_MARK[item.status]}] (${item.id}) ${item.content}`);
  return [header, ...lines].join('\n');
}

import { describe, expect, it } from 'vitest';
import {
  formatTodosForPrompt,
  MAX_TODO_CONTENT_CHARS,
  MAX_TODO_ITEMS,
  normalizeTodos,
  summarizeTodoProgress,
  TodoItem,
} from './todoState';

describe('todoState：normalizeTodos', () => {
  it('拒绝非数组输入', () => {
    for (const bad of [null, undefined, 'task', 123, { content: 'a', status: 'pending' }]) {
      const res = normalizeTodos(bad);
      expect(res.ok).toBe(false);
    }
  });

  it('允许空数组（清空任务清单）', () => {
    expect(normalizeTodos([])).toEqual({ ok: true, todos: [] });
  });

  it('强制上限 30 项，超出报错', () => {
    const ok30 = Array.from({ length: MAX_TODO_ITEMS }, (_, i) => ({
      content: `任务 ${i + 1}`,
      status: 'pending',
    }));
    const res30 = normalizeTodos(ok30);
    expect(res30.ok).toBe(true);
    if (res30.ok) {
      expect(res30.todos).toHaveLength(MAX_TODO_ITEMS);
      expect(res30.todos[0].id).toBe('t1');
      expect(res30.todos[29].id).toBe('t30');
    }

    const tooMany = [...ok30, { content: '第 31 项', status: 'pending' }];
    const res31 = normalizeTodos(tooMany);
    expect(res31.ok).toBe(false);
  });

  it('校验元素类型、非空 content 与合法 status', () => {
    expect(normalizeTodos([null]).ok).toBe(false);
    expect(normalizeTodos([[]]).ok).toBe(false);
    expect(normalizeTodos([{ content: '', status: 'pending' }]).ok).toBe(false);
    expect(normalizeTodos([{ content: '   \n\t  ', status: 'pending' }]).ok).toBe(false);
    expect(normalizeTodos([{ content: 123, status: 'pending' }]).ok).toBe(false);
    expect(normalizeTodos([{ content: '有效任务', status: 'done' }]).ok).toBe(false);
    expect(normalizeTodos([{ content: '有效任务' }]).ok).toBe(false);
  });

  it('规范化多行 content 并安全截断超长文本至 <= 200 字符', () => {
    const longText = 'A'.repeat(MAX_TODO_CONTENT_CHARS + 50);
    const res = normalizeTodos([
      { content: '  第一行\n第二行\r\n第三行  ', status: 'in_progress' },
      { content: longText, status: 'pending' },
    ]);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.todos[0].content).toBe('第一行 第二行 第三行');
      expect(res.todos[1].content.length).toBeLessThanOrEqual(MAX_TODO_CONTENT_CHARS);
      expect(res.todos[1].content.endsWith('…')).toBe(true);
    }
  });

  it('自动生成缺失 id 并对重复 id 去重', () => {
    const res = normalizeTodos([
      { id: 't1', content: '显式 t1', status: 'completed' },
      { content: '缺失 id 自动避让 t1', status: 'in_progress' },
      { id: '   ', content: '空白 id 自动生成', status: 'pending' },
      { id: 'dup', content: '重复 id 首次', status: 'pending' },
      { id: 'dup', content: '重复 id 第二次', status: 'cancelled' },
      { id: 'dup', content: '重复 id 第三次', status: 'pending' },
    ]);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.todos.map((t) => t.id)).toEqual(['t1', 't2', 't3', 'dup', 'dup_2', 'dup_3']);
      expect(new Set(res.todos.map((t) => t.id)).size).toBe(res.todos.length);
    }
  });
});

describe('todoState：summarizeTodoProgress 与 formatTodosForPrompt', () => {
  it('空列表返回全零统计与空字符串', () => {
    expect(summarizeTodoProgress([])).toEqual({
      total: 0,
      completed: 0,
      inProgress: 0,
      pending: 0,
      cancelled: 0,
    });
    expect(formatTodosForPrompt([])).toBe('');
  });

  it('准确统计各状态并渲染紧凑 Markdown 清单', () => {
    const todos: TodoItem[] = [
      { id: 't1', content: '调研 model.ts 接口', status: 'completed' },
      { id: 't2', content: '实现 subagent.ts', status: 'in_progress' },
      { id: 't3', content: '补充单元测试', status: 'pending' },
      { id: 't4', content: '废弃旧方案', status: 'cancelled' },
    ];

    expect(summarizeTodoProgress(todos)).toEqual({
      total: 4,
      completed: 1,
      inProgress: 1,
      pending: 1,
      cancelled: 1,
    });

    const md = formatTodosForPrompt(todos);
    expect(md).toContain('已完成 1/4');
    expect(md).toContain('进行中 1');
    expect(md).toContain('待办 1');
    expect(md).toContain('已取消 1');
    expect(md).toContain('- [x] (t1) 调研 model.ts 接口');
    expect(md).toContain('- [~] (t2) 实现 subagent.ts');
    expect(md).toContain('- [ ] (t3) 补充单元测试');
    expect(md).toContain('- [-] (t4) 废弃旧方案');
  });
});

import { describe, expect, it } from 'vitest';
import {
  MAX_MENTIONS_PER_MESSAGE,
  MentionItem,
  extractMentionTrigger,
  filterMentionItems,
  sanitizeMentions,
  stripMentionTrigger,
} from './mentionSupport';

describe('mentionSupport（@ 上下文引用纯逻辑）', () => {
  it('extractMentionTrigger 在行首、空格或中文标点后正确触发', () => {
    expect(extractMentionTrigger('@', 1)).toEqual({ start: 0, end: 1, query: '' });
    expect(extractMentionTrigger('请看看 @ext', 8)).toEqual({ start: 4, end: 8, query: 'ext' });
    expect(extractMentionTrigger('请修一下，@prob', 10)).toEqual({
      start: 5,
      end: 10,
      query: 'prob',
    });
  });

  it('extractMentionTrigger 不把邮箱或已断开的词误判为触发', () => {
    expect(extractMentionTrigger('user@example.com', 16)).toBeNull();
    expect(extractMentionTrigger('先看 @foo 再说', 10)).toBeNull();
    expect(extractMentionTrigger('普通文本', 4)).toBeNull();
  });

  it('stripMentionTrigger 移除触发片段并折叠多余空格', () => {
    const t = extractMentionTrigger('请看看 @ext 这里', 8)!;
    expect(stripMentionTrigger('请看看 @ext 这里', t)).toEqual({
      text: '请看看 这里',
      caret: 4,
    });
  });

  it('filterMentionItems 支持文件名、路径和中文关键词匹配', () => {
    const pool: MentionItem[] = [
      { id: '@problems', kind: 'problems', label: 'problems', detail: '工作区 2 条诊断' },
      { id: '@git', kind: 'git', label: 'git', detail: '当前未提交 diff' },
      {
        id: 'src/extension.ts',
        kind: 'file',
        label: 'extension.ts',
        detail: 'src/extension.ts',
        path: '/ws/src/extension.ts',
      },
      {
        id: 'src/daemon/server.ts',
        kind: 'file',
        label: 'server.ts',
        detail: 'src/daemon/server.ts',
        path: '/ws/src/daemon/server.ts',
      },
    ];
    expect(filterMentionItems(pool, '报错').map((i) => i.id)).toEqual(['@problems']);
    expect(filterMentionItems(pool, 'diff').map((i) => i.id)).toEqual(['@git']);
    expect(filterMentionItems(pool, 'ext').map((i) => i.id)).toEqual(['src/extension.ts']);
    expect(filterMentionItems(pool, 'daemon').map((i) => i.id)).toEqual(['src/daemon/server.ts']);
  });

  it('sanitizeMentions 过滤非法项、去重并遵守数量上限', () => {
    const raw = [
      { kind: 'problems', id: '@problems', label: 'problems' },
      { kind: 'problems', id: '@problems', label: 'problems' }, // 重复
      { kind: 'file', id: 'a.ts', label: 'a.ts' }, // 缺 path，应丢弃
      { kind: 'file', id: 'b.ts', label: 'b.ts', path: '/ws/b.ts' },
      { kind: 'evil', id: 'x', label: 'x' },
    ];
    expect(sanitizeMentions(raw)).toEqual([
      { kind: 'problems', id: '@problems', label: 'problems' },
      { kind: 'file', id: 'b.ts', label: 'b.ts', path: '/ws/b.ts' },
    ]);

    const many = Array.from({ length: 20 }, (_, i) => ({
      kind: 'file',
      id: `f${i}.ts`,
      label: `f${i}.ts`,
      path: `/ws/f${i}.ts`,
    }));
    expect(sanitizeMentions(many)).toHaveLength(MAX_MENTIONS_PER_MESSAGE);
  });
});

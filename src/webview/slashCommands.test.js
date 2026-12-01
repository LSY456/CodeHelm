import { describe, expect, it } from 'vitest';
import {
  SLASH_COMMANDS,
  extractSlashTrigger,
  filterSlashCommands,
  parseSlashInput,
} from './slashCommands.js';

describe('slashCommands', () => {
  it('注册全部 7 条斜杠命令且每条均含 name / argHint / description', () => {
    const names = SLASH_COMMANDS.map((c) => c.name);
    expect(names).toEqual([
      '/plan',
      '/dev',
      '/compact',
      '/clear',
      '/rollback',
      '/rules',
      '/export',
    ]);
    for (const cmd of SLASH_COMMANDS) {
      expect(typeof cmd.name).toBe('string');
      expect(typeof cmd.argHint).toBe('string');
      expect(typeof cmd.description).toBe('string');
      expect(cmd.description.length).toBeGreaterThan(0);
    }
  });

  describe('extractSlashTrigger', () => {
    it('以 / 开头且光标在首个空白之前时返回触发对象', () => {
      expect(extractSlashTrigger('/', 1)).toEqual({ query: '', start: 0, end: 1 });
      expect(extractSlashTrigger('/pl', 3)).toEqual({ query: 'pl', start: 0, end: 3 });
      expect(extractSlashTrigger('/plan 修一下', 3)).toEqual({ query: 'pl', start: 0, end: 3 });
      expect(extractSlashTrigger('/plan 修一下', 5)).toEqual({ query: 'plan', start: 0, end: 5 });
    });

    it('光标在首个空白之后、非 / 开头、含换行或光标在 / 之前时返回 null', () => {
      expect(extractSlashTrigger('/plan 修一下', 6)).toBeNull();
      expect(extractSlashTrigger('/plan ', 6)).toBeNull();
      expect(extractSlashTrigger(' /plan', 6)).toBeNull();
      expect(extractSlashTrigger('hello /plan', 11)).toBeNull();
      expect(extractSlashTrigger('/plan\n第二行', 3)).toBeNull();
      expect(extractSlashTrigger('/plan\r\n第二行', 3)).toBeNull();
      expect(extractSlashTrigger('/plan', 0)).toBeNull();
      expect(extractSlashTrigger('', 0)).toBeNull();
    });
  });

  describe('filterSlashCommands', () => {
    it('空检索词返回全部命令，前缀匹配排在子串匹配之前', () => {
      expect(filterSlashCommands('')).toHaveLength(7);
      const pMatches = filterSlashCommands('p');
      expect(pMatches[0].name).toBe('/plan');
      expect(pMatches.map((c) => c.name)).toContain('/compact');
      expect(pMatches.map((c) => c.name)).toContain('/export');
    });

    it('支持精确、前缀与中文描述过滤，无匹配返回空数组', () => {
      expect(filterSlashCommands('clear').map((c) => c.name)).toEqual(['/clear']);
      expect(filterSlashCommands('/ro').map((c) => c.name)).toEqual(['/rollback']);
      expect(filterSlashCommands('导出').map((c) => c.name)).toEqual(['/export']);
      expect(filterSlashCommands('not-exists')).toEqual([]);
    });
  });

  describe('parseSlashInput', () => {
    it('解析已注册命令与可选参数', () => {
      expect(parseSlashInput('/clear')).toEqual({ command: '/clear', args: '' });
      expect(parseSlashInput('  /PLAN   重构 auth.ts  ')).toEqual({
        command: '/plan',
        args: '重构 auth.ts',
      });
      expect(parseSlashInput('/dev 跑一下单测\n并总结')).toEqual({
        command: '/dev',
        args: '跑一下单测\n并总结',
      });
      expect(parseSlashInput('/compact')).toEqual({ command: '/compact', args: '' });
      expect(parseSlashInput('/rollback')).toEqual({ command: '/rollback', args: '' });
      expect(parseSlashInput('/rules')).toEqual({ command: '/rules', args: '' });
      expect(parseSlashInput('/export')).toEqual({ command: '/export', args: '' });
    });

    it('未注册命令或普通文本返回 null', () => {
      expect(parseSlashInput('/unknown foo')).toBeNull();
      expect(parseSlashInput('/etc/passwd')).toBeNull();
      expect(parseSlashInput('hello /plan')).toBeNull();
      expect(parseSlashInput('')).toBeNull();
    });
  });
});

import { describe, expect, it, vi } from 'vitest';
import { ServiceRegistry, ToolSlot } from './serviceRegistry';

function makeTool(name: string, readOnly?: boolean): ToolSlot {
  return {
    name,
    readOnly,
    definition: {
      name,
      description: `tool ${name}`,
      parameters: { type: 'object', properties: {} },
    },
    handler: async (input) => ({ ok: true, text: JSON.stringify(input) }),
  };
}

describe('ServiceRegistry（服务注册表与扩展槽）', () => {
  describe('服务注册、查询与逆序释放', () => {
    it('支持泛型注册、查询、存在性检查与默认描述符', () => {
      const reg = new ServiceRegistry();
      const cfg = { port: 8080 };
      reg.registerService('config', cfg);

      expect(reg.hasService('config')).toBe(true);
      expect(reg.hasService('missing')).toBe(false);
      expect(reg.getService<typeof cfg>('config')).toBe(cfg);
      expect(reg.getService('missing')).toBeUndefined();

      const snap = reg.snapshot();
      expect(snap.services).toEqual([{ name: 'config', kind: 'core', status: 'ready' }]);
    });

    it('按注册逆序调用 dispose，且单点异常不阻断其它服务释放', async () => {
      const reg = new ServiceRegistry();
      const order: string[] = [];

      reg.registerService('first', { id: 1 }, { kind: 'core' }, () => {
        order.push('first');
      });
      reg.registerService('second', { id: 2 }, { kind: 'core' }, async () => {
        order.push('second-start');
        throw new Error('dispose boom');
      });
      reg.registerService('third', { id: 3 }, { kind: 'core' }, async () => {
        await Promise.resolve();
        order.push('third');
      });

      await expect(reg.disposeAll()).resolves.toBeUndefined();
      expect(order).toEqual(['third', 'second-start', 'first']);
      expect(reg.hasService('first')).toBe(false);
      expect(reg.hasService('third')).toBe(false);

      // 再次调用 disposeAll 幂等安全
      await reg.disposeAll();
      expect(order).toEqual(['third', 'second-start', 'first']);
    });

    it('同名覆盖服务时更新实例并按最新注册顺序逆序释放', async () => {
      const reg = new ServiceRegistry();
      const order: string[] = [];

      reg.registerService('a', 1, undefined, () => {
        order.push('a-old');
      });
      reg.registerService('b', 2, undefined, () => {
        order.push('b');
      });
      reg.registerService('a', 3, { status: 'degraded' }, () => {
        order.push('a-new');
      });

      expect(reg.getService<number>('a')).toBe(3);
      await reg.disposeAll();
      expect(order).toEqual(['a-new', 'b']);
    });
  });

  describe('ToolSlot 扩展槽', () => {
    it('支持注册、查找、列举与同名覆盖', async () => {
      const reg = new ServiceRegistry();
      const t1 = makeTool('read_doc', true);
      const t2 = makeTool('write_doc', false);

      reg.registerTool(t1);
      reg.registerTool(t2);

      expect(reg.getTool('read_doc')).toBe(t1);
      expect(reg.getTool('unknown')).toBeUndefined();
      expect(reg.listTools().map((t) => t.name)).toEqual(['read_doc', 'write_doc']);

      const res = await reg.getTool('read_doc')!.handler({ path: 'a.md' });
      expect(res).toEqual({ ok: true, text: '{"path":"a.md"}' });

      const t1Updated = makeTool('read_doc', false);
      reg.registerTool(t1Updated);
      expect(reg.getTool('read_doc')).toBe(t1Updated);
      expect(reg.listTools()).toHaveLength(2);
    });
  });

  describe('ContextSlot 扩展槽', () => {
    it('按 priority 升序执行，支持同步与异步 provide 并跳过空内容', async () => {
      const reg = new ServiceRegistry();
      reg.registerContextProvider({
        name: 'low',
        priority: 30,
        provide: () => 'LOW',
      });
      reg.registerContextProvider({
        name: 'high',
        priority: 10,
        provide: async () => '  HIGH  ',
      });
      reg.registerContextProvider({
        name: 'empty',
        priority: 15,
        provide: () => '   \n\t  ',
      });
      reg.registerContextProvider({
        name: 'mid',
        priority: 20,
        provide: () => 'MID',
      });

      const result = await reg.collectContext(100);
      expect(result.section).toBe('HIGH\n\nMID\n\nLOW');
      expect(result.sources).toEqual([
        { name: 'high', chars: 4 },
        { name: 'mid', chars: 3 },
        { name: 'low', chars: 3 },
      ]);
    });

    it('支持单槽 maxChars 截断与总字符预算截断', async () => {
      const reg = new ServiceRegistry();
      reg.registerContextProvider({
        name: 'p1',
        priority: 1,
        maxChars: 5,
        provide: () => '1234567890',
      });
      reg.registerContextProvider({
        name: 'p2',
        priority: 2,
        provide: () => 'ABCDEFGHIJ',
      });
      reg.registerContextProvider({
        name: 'p3',
        priority: 3,
        provide: () => 'NEVER_INCLUDED',
      });

      // p1 占 5 字符，分隔符 "\n\n" 占 2 字符，剩余 3 字符给 p2，总长严格 <= 10
      const result = await reg.collectContext(10);
      expect(result.section).toBe('12345\n\nABC');
      expect(result.section.length).toBeLessThanOrEqual(10);
      expect(result.sources).toEqual([
        { name: 'p1', chars: 5 },
        { name: 'p2', chars: 3 },
      ]);

      expect(await reg.collectContext(0)).toEqual({ section: '', sources: [] });
    });

    it('单槽抛错时安全隔离不崩溃，继续收集其它上下文槽', async () => {
      const reg = new ServiceRegistry();
      reg.registerContextProvider({
        name: 'broken-sync',
        priority: 1,
        provide: () => {
          throw new Error('sync fail');
        },
      });
      reg.registerContextProvider({
        name: 'broken-async',
        priority: 2,
        provide: async () => {
          throw new Error('async fail');
        },
      });
      reg.registerContextProvider({
        name: 'healthy',
        priority: 3,
        provide: () => 'OK_CTX',
      });

      const result = await reg.collectContext(200);
      expect(result.section).toBe('OK_CTX');
      expect(result.sources).toEqual([{ name: 'healthy', chars: 6 }]);
    });
  });

  describe('LifecycleHookSlot 扩展槽', () => {
    it('按顺序执行各阶段 hook，单点异常隔离并返回告警数组不阻断后续 hook', async () => {
      const reg = new ServiceRegistry();
      const events: string[] = [];

      reg.registerHook({
        name: 'failing-hook',
        beforeTool: () => {
          events.push('before:fail');
          throw new Error('before boom');
        },
        afterTool: async () => {
          events.push('after:fail');
          throw new Error('after boom');
        },
        onSessionEnd: () => {
          events.push('end:fail');
          throw 'string error';
        },
      });

      const afterSpy = vi.fn();
      reg.registerHook({
        name: 'healthy-hook',
        beforeTool: (tool, input) => {
          events.push(`before:ok:${tool}:${String(input.x)}`);
        },
        afterTool: (tool, ok, durationMs) => {
          events.push(`after:ok:${tool}:${ok}:${durationMs}`);
          afterSpy(tool, ok, durationMs);
        },
        onSessionEnd: (reason) => {
          events.push(`end:ok:${reason}`);
        },
      });

      const w1 = await reg.runBeforeTool('edit_file', { x: 42 });
      const w2 = await reg.runAfterTool('edit_file', true, 12);
      const w3 = await reg.runSessionEnd('completed');

      expect(w1).toHaveLength(1);
      expect(w1[0]).toContain('failing-hook');
      expect(w1[0]).toContain('beforeTool');
      expect(w1[0]).toContain('before boom');

      expect(w2).toHaveLength(1);
      expect(w2[0]).toContain('afterTool');
      expect(w2[0]).toContain('after boom');
      expect(afterSpy).toHaveBeenCalledWith('edit_file', true, 12);

      expect(w3).toHaveLength(1);
      expect(w3[0]).toContain('onSessionEnd');
      expect(w3[0]).toContain('string error');

      expect(events).toEqual([
        'before:fail',
        'before:ok:edit_file:42',
        'after:fail',
        'after:ok:edit_file:true:12',
        'end:fail',
        'end:ok:completed',
      ]);
    });

    it('replaceHooksByGroup 按分组原子替换钩子且保留其它分组与未分组钩子', () => {
      const reg = new ServiceRegistry();
      reg.registerHook({ name: 'core-audit', afterTool: () => {} });
      reg.registerHook({ name: 'old-decl-a', group: 'declarative', afterTool: () => {} });
      reg.registerHook({ name: 'old-decl-b', group: 'declarative', afterTool: () => {} });
      reg.registerHook({ name: 'plugin-x', group: 'custom', afterTool: () => {} });

      reg.replaceHooksByGroup('declarative', [{ name: 'new-decl-c', afterTool: () => {} }]);

      expect(reg.snapshot().hooks).toEqual(['core-audit', 'plugin-x', 'new-decl-c']);
    });
  });

  describe('snapshot()', () => {
    it('返回可序列化且与内部状态隔离的快照结构', () => {
      const reg = new ServiceRegistry();
      reg.registerService(
        'model',
        { invoke: () => null },
        {
          kind: 'core',
          description: 'LLM client',
          status: 'ready',
          meta: { provider: 'deepseek' },
        },
      );
      reg.registerTool(makeTool('grep_search', true));
      reg.registerTool(makeTool('run_cmd'));
      reg.registerContextProvider({ name: 'ctx-b', priority: 20, provide: () => 'b' });
      reg.registerContextProvider({ name: 'ctx-a', priority: 10, provide: () => 'a' });
      reg.registerHook({ name: 'audit-hook' });

      const snap = reg.snapshot();
      expect(snap).toEqual({
        services: [
          {
            name: 'model',
            kind: 'core',
            description: 'LLM client',
            status: 'ready',
            meta: { provider: 'deepseek' },
          },
        ],
        tools: [
          { name: 'grep_search', readOnly: true },
          { name: 'run_cmd', readOnly: false },
        ],
        contextProviders: ['ctx-a', 'ctx-b'],
        hooks: ['audit-hook'],
      });

      // 可 JSON 序列化且修改快照不影响注册表内部
      expect(() => JSON.stringify(snap)).not.toThrow();
      snap.services[0].status = 'disabled';
      if (snap.services[0].meta) {
        snap.services[0].meta.provider = 'mutated';
      }
      const snap2 = reg.snapshot();
      expect(snap2.services[0].status).toBe('ready');
      expect(snap2.services[0].meta).toEqual({ provider: 'deepseek' });
    });
  });
});

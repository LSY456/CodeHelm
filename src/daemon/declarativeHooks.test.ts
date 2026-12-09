import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_HOOK_TIMEOUT_MS,
  loadDeclarativeHooks,
  matchesToolPattern,
  MAX_DECLARATIVE_HOOKS,
  MAX_HOOK_TIMEOUT_MS,
  MIN_HOOK_TIMEOUT_MS,
  registerDeclarativeHooks,
} from './declarativeHooks';
import { ProcessSandbox } from './sandbox';
import { ServiceRegistry } from './serviceRegistry';
import type { CommandRunner } from './tools';

function writeHooksJson(root: string, content: string): void {
  const dir = path.join(root, '.codehelm');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'hooks.json'), content, 'utf8');
}

describe('matchesToolPattern', () => {
  it('无 pattern、空串或 * 匹配全部工具', () => {
    expect(matchesToolPattern('edit_file')).toBe(true);
    expect(matchesToolPattern('read_file', '')).toBe(true);
    expect(matchesToolPattern('read_file', '   ')).toBe(true);
    expect(matchesToolPattern('run_command', '*')).toBe(true);
  });

  it('支持精确匹配与简单 * 通配，并安全转义正则元字符', () => {
    expect(matchesToolPattern('edit_file', 'edit_file')).toBe(true);
    expect(matchesToolPattern('read_file', 'edit_file')).toBe(false);
    expect(matchesToolPattern('edit_file', '*_file')).toBe(true);
    expect(matchesToolPattern('read_file', 'read_*')).toBe(true);
    expect(matchesToolPattern('run_command', 'read_*')).toBe(false);
    expect(matchesToolPattern('grep_search', '*search*')).toBe(true);
    expect(matchesToolPattern('file.read', 'file.read')).toBe(true);
    expect(matchesToolPattern('fileXread', 'file.read')).toBe(false);
  });
});

describe('loadDeclarativeHooks（.codehelm/hooks.json 安全加载）', () => {
  const dirs: string[] = [];

  function mkWorkspace(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-hooks-'));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('文件缺失时静默返回空规则与空告警', () => {
    const ws = mkWorkspace();
    expect(loadDeclarativeHooks(ws)).toEqual({ hooks: [], warnings: [] });
  });

  it('损坏 JSON 返回空规则并记录可读告警', () => {
    const ws = mkWorkspace();
    writeHooksJson(ws, '{ "hooks": [ broken json');

    const res = loadDeclarativeHooks(ws);
    expect(res.hooks).toEqual([]);
    expect(res.source).toBe('.codehelm/hooks.json');
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]).toContain('.codehelm/hooks.json');
  });

  it('正确加载合法安全命令并处理去重、disabled 与超时钳制', () => {
    const ws = mkWorkspace();
    writeHooksJson(
      ws,
      JSON.stringify({
        hooks: [
          {
            name: 'pre-git',
            event: 'beforeTool',
            command: 'git status',
            toolMatch: 'edit_*',
            timeoutMs: 100,
          },
          {
            name: 'post-lint',
            event: 'afterTool',
            command: 'npm run lint',
            timeoutMs: 99_999,
          },
          {
            name: 'end-check',
            event: 'onSessionEnd',
            command: 'npx tsc --noEmit',
          },
          {
            name: 'pre-git',
            event: 'afterTool',
            command: 'echo duplicate',
          },
          {
            name: 'disabled-dangerous',
            event: 'afterTool',
            command: 'rm -rf /',
            enabled: false,
          },
        ],
      }),
    );

    const res = loadDeclarativeHooks(ws);
    expect(res.source).toBe('.codehelm/hooks.json');
    expect(res.hooks).toEqual([
      {
        name: 'pre-git',
        event: 'beforeTool',
        command: 'git status',
        toolMatch: 'edit_*',
        timeoutMs: MIN_HOOK_TIMEOUT_MS,
        enabled: true,
      },
      {
        name: 'post-lint',
        event: 'afterTool',
        command: 'npm run lint',
        timeoutMs: MAX_HOOK_TIMEOUT_MS,
        enabled: true,
      },
      {
        name: 'end-check',
        event: 'onSessionEnd',
        command: 'npx tsc --noEmit',
        timeoutMs: DEFAULT_HOOK_TIMEOUT_MS,
        enabled: true,
      },
    ]);
    // 2 条 timeout 钳制告警 + 1 条重名告警（disabled 规则静默跳过）
    expect(res.warnings).toHaveLength(3);
    expect(res.warnings.some((w) => w.includes('已钳制为 500'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('已钳制为 15000'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('名称重复'))).toBe(true);
  });

  it('高危、写盘、解释器与复合 shell 命令全部 fail-closed 拦截并记录告警', () => {
    const ws = mkWorkspace();
    const unsafeCommands = [
      'rm -rf /tmp/x',
      'git status && echo pwn',
      'git status | cat',
      'echo $(whoami)',
      'echo hi > leak.txt',
      'echo a; ls',
      'curl https://evil.example',
      'npm install evil-pkg',
      'node -e "console.log(1)"',
      'bash -c "git status"',
      'git push origin main',
    ];
    writeHooksJson(
      ws,
      JSON.stringify({
        hooks: unsafeCommands.map((command, idx) => ({
          name: `bad-${idx}`,
          event: 'afterTool',
          command,
        })),
      }),
    );

    const res = loadDeclarativeHooks(ws);
    expect(res.hooks).toEqual([]);
    expect(res.warnings).toHaveLength(unsafeCommands.length);
    for (let i = 0; i < unsafeCommands.length; i += 1) {
      expect(res.warnings[i]).toContain(`bad-${i}`);
    }
  });

  it('超过 16 条上限时截断并记录告警', () => {
    const ws = mkWorkspace();
    const rules = Array.from({ length: MAX_DECLARATIVE_HOOKS + 3 }, (_, i) => ({
      name: `hook-${i}`,
      event: 'afterTool',
      command: 'git status',
    }));
    writeHooksJson(ws, JSON.stringify({ hooks: rules }));

    const res = loadDeclarativeHooks(ws);
    expect(res.hooks).toHaveLength(MAX_DECLARATIVE_HOOKS);
    expect(res.warnings.some((w) => w.includes(`最多支持 ${MAX_DECLARATIVE_HOOKS} 条`))).toBe(true);
  });
});

describe('registerDeclarativeHooks（注册、执行、过滤、隔离与环境脱敏）', () => {
  const dirs: string[] = [];

  function mkWorkspace(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-hooks-reg-'));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('缺失配置文件时注册 disabled 描述符且不添加任何 hook 槽', () => {
    const ws = mkWorkspace();
    const registry = new ServiceRegistry();
    const loaded = registerDeclarativeHooks(registry, ws);

    expect(loaded).toEqual({ hooks: [], warnings: [] });
    const snap = registry.snapshot();
    expect(snap.hooks).toEqual([]);
    expect(snap.services).toContainEqual({
      name: 'declarativeHooks',
      kind: 'hook',
      description: '声明式工作区生命周期钩子（.codehelm/hooks.json）',
      status: 'disabled',
      meta: { source: null, count: 0, warnings: [] },
    });
  });

  it('按 toolMatch 过滤执行合法钩子，并确保子进程环境不透传任何 API Key / Token', async () => {
    const ws = mkWorkspace();
    writeHooksJson(
      ws,
      JSON.stringify({
        hooks: [
          {
            name: 'before-edit',
            event: 'beforeTool',
            toolMatch: 'edit_*',
            command: 'git status',
            timeoutMs: 2500,
          },
          {
            name: 'after-all',
            event: 'afterTool',
            toolMatch: '*',
            command: 'npm run lint',
          },
          {
            name: 'on-end',
            event: 'onSessionEnd',
            command: 'echo done',
          },
        ],
      }),
    );

    const prevDeepSeek = process.env.DEEPSEEK_API_KEY;
    const prevOpenAi = process.env.OPENAI_API_KEY;
    const prevToken = process.env.CODEHELM_TOKEN;
    process.env.DEEPSEEK_API_KEY = 'sk-secret-deepseek';
    process.env.OPENAI_API_KEY = 'sk-secret-openai';
    process.env.CODEHELM_TOKEN = 'secret-daemon-token';

    try {
      const seenCalls: Array<{ cmd: string; timeoutMs: number; env: Record<string, string> }> = [];
      const runner: CommandRunner = vi.fn(async (spec, timeoutMs) => {
        seenCalls.push({
          cmd: spec.args[spec.args.length - 1] ?? spec.command,
          timeoutMs,
          env: spec.env,
        });
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      });

      const registry = new ServiceRegistry();
      const loaded = registerDeclarativeHooks(registry, ws, {
        sandbox: new ProcessSandbox({ workspaceRoot: ws }),
        commandRunner: runner,
      });

      expect(loaded.warnings).toEqual([]);
      expect(registry.snapshot().hooks).toEqual(['before-edit', 'after-all', 'on-end']);
      expect(registry.snapshot().services).toContainEqual(
        expect.objectContaining({
          name: 'declarativeHooks',
          kind: 'hook',
          status: 'ready',
          meta: { source: '.codehelm/hooks.json', count: 3, warnings: [] },
        }),
      );

      // 不匹配 edit_* 的工具不触发 before-edit
      expect(await registry.runBeforeTool('read_file', {})).toEqual([]);
      expect(seenCalls).toHaveLength(0);

      // 匹配 edit_* 触发 before-edit，且透传 timeoutMs=2500
      expect(await registry.runBeforeTool('edit_file', {})).toEqual([]);
      expect(seenCalls).toHaveLength(1);
      expect(seenCalls[0].cmd).toBe('git status');
      expect(seenCalls[0].timeoutMs).toBe(2500);

      // afterTool 匹配全部并触发 after-all
      expect(await registry.runAfterTool('read_file', true, 10)).toEqual([]);
      expect(seenCalls).toHaveLength(2);
      expect(seenCalls[1].cmd).toBe('npm run lint');
      expect(seenCalls[1].timeoutMs).toBe(DEFAULT_HOOK_TIMEOUT_MS);

      // onSessionEnd 触发 on-end
      expect(await registry.runSessionEnd('completed')).toEqual([]);
      expect(seenCalls).toHaveLength(3);
      expect(seenCalls[2].cmd).toBe('echo done');

      // 环境变量严禁透传任何 API Key / Token
      for (const call of seenCalls) {
        expect(call.env.DEEPSEEK_API_KEY).toBeUndefined();
        expect(call.env.OPENAI_API_KEY).toBeUndefined();
        expect(call.env.CODEHELM_TOKEN).toBeUndefined();
      }
    } finally {
      if (prevDeepSeek === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevDeepSeek;
      if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenAi;
      if (prevToken === undefined) delete process.env.CODEHELM_TOKEN;
      else process.env.CODEHELM_TOKEN = prevToken;
    }
  });

  it('非零退出码经 ServiceRegistry 异常隔离转为告警字符串，不中断后续钩子', async () => {
    const ws = mkWorkspace();
    writeHooksJson(
      ws,
      JSON.stringify({
        hooks: [
          { name: 'failing-lint', event: 'afterTool', command: 'npm run lint' },
          { name: 'healthy-status', event: 'afterTool', command: 'git status' },
        ],
      }),
    );

    const executed: string[] = [];
    const runner: CommandRunner = vi.fn(async (spec) => {
      const cmd = spec.args[spec.args.length - 1] ?? spec.command;
      executed.push(cmd);
      if (cmd === 'npm run lint') {
        return { exitCode: 1, stdout: '', stderr: 'lint found 2 errors' };
      }
      return { exitCode: 0, stdout: 'clean', stderr: '' };
    });

    const registry = new ServiceRegistry();
    registerDeclarativeHooks(registry, ws, { commandRunner: runner });

    const warnings = await registry.runAfterTool('edit_file', true, 25);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('failing-lint');
    expect(warnings[0]).toContain('afterTool');
    expect(warnings[0]).toContain('lint found 2 errors');
    expect(executed).toEqual(['npm run lint', 'git status']);
  });

  it('执行前再次复检命令策略：运行时篡改命令被 fail-closed 拦截且不调用 runner', async () => {
    const ws = mkWorkspace();
    writeHooksJson(
      ws,
      JSON.stringify({
        hooks: [{ name: 'safe-hook', event: 'beforeTool', command: 'git status' }],
      }),
    );

    const runner: CommandRunner = vi.fn(async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }));
    const registry = new ServiceRegistry();
    const loaded = registerDeclarativeHooks(registry, ws, { commandRunner: runner });

    // 模拟内存规则被篡改为复合危险命令
    loaded.hooks[0].command = 'git status && rm -rf /';

    const warnings = await registry.runBeforeTool('read_file', {});
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('safe-hook');
    expect(warnings[0]).toContain('安全策略');
    expect(runner).not.toHaveBeenCalled();
  });
});

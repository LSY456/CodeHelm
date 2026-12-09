import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  ERROR_CODES,
  EVENTS,
  METHODS,
  type HooksReloadResult,
  type ServicesListResult,
} from '../../shared/protocol';
import {
  createConnectionRuntime,
  resolveAgentDecision,
  resolveAgentMode,
  RuntimeConfig,
  startDaemonServer,
  withChangedFiles,
} from './server';
import { ServiceRegistry } from './serviceRegistry';
import { DEFAULT_APPROVAL_TTL_MS } from './sessionManager';

/**
 * P0-4 回归：能力与运行时配置必须**连接级**，不得是服务实例级。
 *
 * 背景：daemon 可被同一工作区的多个 VSCode 窗口复用（auto 探测复用 .codehelm/daemon.json），
 * 旧实现把 capabilities / approvalTtlMs / 模型配置挂在服务实例上，最后一个 initialize
 * 会整体覆盖所有人——A 窗口声明的 allowedTools 白名单会被 B 窗口的空配置静默冲掉。
 *
 * 这里锁定的两件事：
 *  1. createConnectionRuntime 每次调用产出的对象**互不共享引用**（隔离的物理前提）；
 *  2. resolveAgentMode 的 auto 切换语义（有 apiKey 走真实模型）。
 */

function base(): Parameters<typeof createConnectionRuntime>[0] {
  return { token: 't', workspaceRoot: '/tmp/ws' };
}

describe('createConnectionRuntime（P0-4 连接级隔离）', () => {
  it('两次调用产出相互独立的 capabilities（改一个不影响另一个）', () => {
    const a = createConnectionRuntime(base());
    const b = createConnectionRuntime(base());

    // 模拟 A 连接 initialize 声明白名单
    a.capabilities.allowedTools.push('read_file');
    a.capabilities.allowedDirs.push('/tmp/ws/sub');
    a.capabilities.maxConcurrency = 2;

    expect(b.capabilities.allowedTools).toEqual([]);
    expect(b.capabilities.allowedDirs).toEqual([]);
    expect(b.capabilities.maxConcurrency).toBe(0);
  });

  it('两次调用产出相互独立的 runtime（apiKey / model 不串味）', () => {
    const a = createConnectionRuntime(base());
    const b = createConnectionRuntime(base());

    a.runtime.apiKey = 'sk-a';
    a.runtime.baseURL = 'https://a.example/v1';
    a.runtime.model = 'model-a';
    a.runtime.agent = 'real';

    expect(b.runtime.apiKey).toBe('');
    expect(b.runtime.baseURL).toBe('');
    expect(b.runtime.model).toBe('');
    expect(b.runtime.agent).toBe('auto');
  });

  it('数组字段不是同一引用（防隐式共享）', () => {
    const a = createConnectionRuntime(base());
    const b = createConnectionRuntime(base());
    expect(a.capabilities.allowedTools).not.toBe(b.capabilities.allowedTools);
    expect(a.capabilities.allowedDirs).not.toBe(b.capabilities.allowedDirs);
  });

  it('缺省值来自 CLI 参数与常量', () => {
    const rt = createConnectionRuntime({
      token: 't',
      workspaceRoot: '/tmp/ws',
      apiKey: 'sk-cli',
      preset: 'fast',
      agent: 'mock',
      provider: 'anthropic',
    });
    expect(rt.runtime.apiKey).toBe('sk-cli');
    expect(rt.runtime.preset).toBe('fast');
    expect(rt.runtime.agent).toBe('mock');
    expect(rt.runtime.provider).toBe('anthropic');
    // 白名单缺省为空 = 全部允许（由 Agent 侧解释该语义）
    expect(rt.capabilities.allowedTools).toEqual([]);
    expect(rt.approvalTtlMs).toBe(DEFAULT_APPROVAL_TTL_MS);
  });

  it('未传 CLI 参数时 agent/provider 缺省为 auto', () => {
    const rt = createConnectionRuntime(base());
    expect(rt.runtime.agent).toBe('auto');
    expect(rt.runtime.provider).toBe('auto');
    expect(rt.runtime.apiKey).toBe('');
  });
});

describe('resolveAgentMode（auto 切换）', () => {
  const mk = (over: Partial<RuntimeConfig>): RuntimeConfig => ({
    apiKey: '',
    baseURL: '',
    model: '',
    agent: 'auto',
    provider: 'auto',
    ...over,
  });

  it('显式 real 优先，即便无 apiKey', () => {
    expect(resolveAgentMode(mk({ agent: 'real' }))).toBe('real');
  });

  it('显式 mock 优先，即便有 apiKey', () => {
    expect(resolveAgentMode(mk({ agent: 'mock', apiKey: 'sk-x' }))).toBe('mock');
  });

  it('auto + 有 apiKey -> real', () => {
    expect(resolveAgentMode(mk({ agent: 'auto', apiKey: 'sk-x' }))).toBe('real');
  });

  it('auto + 无 apiKey -> mock（远端端点仍需鉴权）', () => {
    expect(resolveAgentMode(mk({ agent: 'auto' }))).toBe('mock');
    expect(resolveAgentMode(mk({ agent: 'auto', apiKey: '' }))).toBe('mock');
    expect(resolveAgentMode(mk({ agent: 'auto', baseURL: 'https://api.deepseek.com/v1' }))).toBe(
      'mock',
    );
  });

  it('auto + 本机回环服务（Ollama 等）无 apiKey -> real', () => {
    expect(
      resolveAgentDecision(mk({ agent: 'auto', baseURL: 'http://localhost:11434/v1' })),
    ).toEqual({
      mode: 'real',
    });
    expect(
      resolveAgentDecision(mk({ agent: 'auto', baseURL: 'http://127.0.0.1:11434/v1' })),
    ).toEqual({
      mode: 'real',
    });
  });
});

/**
 * 「静默降级成 mock」防护：模式之外还必须给出**成因**，UI 才能提示"演示模式"。
 * 没有成因时，用户看到的关键字模拟回复会被误当成真实模型输出。
 */
describe('resolveAgentDecision（模式 + 成因）', () => {
  const mk = (over: Partial<RuntimeConfig>): RuntimeConfig => ({
    apiKey: '',
    baseURL: '',
    model: '',
    agent: 'auto',
    provider: 'auto',
    ...over,
  });

  it('auto + 无 apiKey -> mock，并给出 no-api-key 成因', () => {
    expect(resolveAgentDecision(mk({ agent: 'auto' }))).toEqual({
      mode: 'mock',
      reason: 'no-api-key',
    });
  });

  it('显式 mock -> mock，并给出 forced-mock 成因（与"忘了配 Key"区分）', () => {
    expect(resolveAgentDecision(mk({ agent: 'mock', apiKey: 'sk-x' }))).toEqual({
      mode: 'mock',
      reason: 'forced-mock',
    });
  });

  it('走真实模型时不带成因（没有需要解释的降级）', () => {
    expect(resolveAgentDecision(mk({ agent: 'auto', apiKey: 'sk-x' }))).toEqual({ mode: 'real' });
    expect(resolveAgentDecision(mk({ agent: 'real' }))).toEqual({ mode: 'real' });
  });

  it('与 resolveAgentMode 同源：任何输入下模式的结论都一致', () => {
    const cases: Partial<RuntimeConfig>[] = [
      { agent: 'auto' },
      { agent: 'auto', apiKey: 'sk-x' },
      { agent: 'mock', apiKey: 'sk-x' },
      { agent: 'real' },
    ];
    for (const c of cases) {
      expect(resolveAgentMode(mk(c))).toBe(resolveAgentDecision(mk(c)).mode);
    }
  });
});

/**
 * 批次 11-3：会话结束时给 `SessionEnded` 补 `changedFiles`。
 *
 * 这个数是面板「本次会话改动了 N 个文件，可一键回滚」的唯一来源。两个分支最要紧：
 * 0 是**有效事实**（面板据此不提示），而读不出来时**不能**补 0 ——
 * "0 个文件"会让用户以为没什么可回滚，正好与事实相反。
 */
describe('withChangedFiles（批次 11-3 回滚可发现性）', () => {
  it('为空时补上快照条目数', () => {
    const p: { sessionId: string; changedFiles?: number } = { sessionId: 's1' };
    withChangedFiles(p, () => 3);
    expect(p.changedFiles).toBe(3);
  });

  it('0 也如实写入：会话结束但确实没改动，是有效事实', () => {
    const p: { sessionId: string; changedFiles?: number } = { sessionId: 's1' };
    withChangedFiles(p, () => 0);
    expect(p.changedFiles).toBe(0);
  });

  it('发射方自己算过就不覆盖（幂等，以发射方为准）', () => {
    const p = { sessionId: 's1', changedFiles: 7 };
    withChangedFiles(p, () => 3);
    expect(p.changedFiles).toBe(7);
  });

  it('读不出索引时**不补**，绝不用 0 冒充', () => {
    const p: { sessionId: string; changedFiles?: number } = { sessionId: 's1' };
    withChangedFiles(p, () => {
      throw new Error('EACCES');
    });
    expect('changedFiles' in p).toBe(false);
  });

  it('非有限值（NaN / 负数）不写入：宁可没有这个字段，也不给错的数', () => {
    const a: { sessionId: string; changedFiles?: number } = { sessionId: 's1' };
    withChangedFiles(a, () => Number.NaN);
    expect('changedFiles' in a).toBe(false);

    const b: { sessionId: string; changedFiles?: number } = { sessionId: 's1' };
    withChangedFiles(b, () => -1);
    expect('changedFiles' in b).toBe(false);
  });
});

function makeRpcClient(port: number, token: string) {
  return new Promise<{
    request: <T = unknown>(method: string, params?: unknown) => Promise<T>;
    waitEvent: (pred: (method: string, params: Record<string, unknown>) => boolean) => Promise<{
      method: string;
      params: Record<string, unknown>;
    }>;
    close: () => void;
  }>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    let seq = 0;
    const pending = new Map<
      number,
      { resolve: (v: unknown) => void; reject: (e: Error & { code?: number }) => void }
    >();
    const events: Array<{ method: string; params: Record<string, unknown> }> = [];
    const waiters: Array<{
      pred: (m: string, p: Record<string, unknown>) => boolean;
      resolve: (e: { method: string; params: Record<string, unknown> }) => void;
    }> = [];

    ws.on('open', () => {
      resolve({
        request: <T = unknown>(method: string, params?: unknown) =>
          new Promise<T>((res, rej) => {
            const id = ++seq;
            pending.set(id, {
              resolve: (v) => res(v as T),
              reject: rej,
            });
            ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
          }),
        waitEvent: (pred) => {
          const hit = events.find((e) => pred(e.method, e.params));
          if (hit) return Promise.resolve(hit);
          return new Promise((res) => waiters.push({ pred, resolve: res }));
        },
        close: () => ws.close(),
      });
    });
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        result?: unknown;
        error?: { code: number; message: string };
      };
      if (msg.id !== undefined) {
        const h = pending.get(msg.id);
        if (!h) return;
        pending.delete(msg.id);
        if (msg.error) {
          const e = new Error(msg.error.message) as Error & { code?: number };
          e.code = msg.error.code;
          h.reject(e);
        } else {
          h.resolve(msg.result);
        }
        return;
      }
      if (msg.method) {
        const ev = { method: msg.method, params: msg.params ?? {} };
        events.push(ev);
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i].pred(ev.method, ev.params)) {
            const w = waiters.splice(i, 1)[0];
            w.resolve(ev);
          }
        }
      }
    });
    ws.on('error', reject);
  });
}

describe('Spec 002：server 协议级 Git Worktree 隔离、合并与清理', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      try {
        await fn();
      } catch (err) {
        // diffsonar-ignore: 清理测试服务器/临时目录失败不影响断言
        void err;
      }
    }
  });

  it('session.create({ worktree: true }) 在独立工作树完成补丁与 file.read，主工作区脏缓冲拦截合并且干净时成功合并', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-srv-wt-'));
    cleanups.push(() => fs.rmSync(repo, { recursive: true, force: true }));
    const targetFile = path.join(repo, 'hello.txt');
    fs.writeFileSync(targetFile, 'PRIMARY_BASE\n', 'utf8');
    execFileSync('git', ['init'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['add', '.'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, windowsHide: true });

    const token = 'test-wt-token';
    const srv = await startDaemonServer({ token, workspaceRoot: repo });
    cleanups.push(() => srv.close());

    const rpc = await makeRpcClient(srv.port, token);
    cleanups.push(() => rpc.close());

    const init = await rpc.request<{ capabilities: { worktree?: boolean } }>(METHODS.Initialize, {
      workspaceRoot: repo,
      client: { name: 'vitest', version: '1.0' },
    });
    expect(init.capabilities.worktree).toBe(true);

    const created = await rpc.request<{
      sessionId: string;
      worktree?: { sessionId: string; path: string; branch: string };
    }>(METHODS.SessionCreate, { worktree: true });
    expect(created.worktree).toBeDefined();
    const wt = created.worktree!;
    expect(wt.path).toContain('.codehelm');

    // 先把主工作区文件标为编辑器脏文档：验证隔离会话不受污染，但合并时会被拦截
    await rpc.request(METHODS.WorkspaceSyncDirty, {
      files: [{ path: targetFile, content: 'UNSAVED_IN_EDITOR\n' }],
    });

    const wtFile = path.join(wt.path, 'hello.txt');
    await rpc.request(METHODS.SessionSend, {
      sessionId: created.sessionId,
      prompt: '请修改这个文件 write edit',
      attachments: [{ kind: 'file', path: wtFile, name: 'hello.txt', content: 'PRIMARY_BASE\n' }],
    });
    const pendingPatch = await rpc.waitEvent((m) => m === EVENTS.FilePatchPending);
    expect(String(pendingPatch.params.path).toLowerCase()).toBe(
      fs.realpathSync(wtFile).toLowerCase(),
    );

    // 验证合并前主工作区脏文档会拦截 merge（哪怕 session 仍在 pending 态也要报 Busy）
    await expect(
      rpc.request(METHODS.WorktreeMerge, { sessionId: created.sessionId }),
    ).rejects.toMatchObject({ code: ERROR_CODES.Busy });

    await rpc.request(METHODS.FilePatchRespond, {
      sessionId: created.sessionId,
      patchId: String(pendingPatch.params.patchId),
      accept: true,
    });
    await rpc.waitEvent((m) => m === EVENTS.SessionEnded);

    // 主工作区仍然保持原样
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('PRIMARY_BASE\n');

    // 通过 file.read 允许读取隔离工作树内的已改动文件
    const readWt = await rpc.request<{ content: string }>(METHODS.FileRead, { path: wtFile });
    expect(readWt.content).not.toBe('PRIMARY_BASE\n');

    // 存在主工作区脏缓冲时，worktree.merge 必须拒绝合并并列出 dirtyFiles
    const blocked = await rpc.request<{ ok: boolean; dirtyFiles: string[] }>(
      METHODS.WorktreeMerge,
      {
        sessionId: created.sessionId,
      },
    );
    expect(blocked.ok).toBe(false);
    expect(blocked.dirtyFiles).toHaveLength(1);

    // 清空脏文档覆盖层后再次合并 -> 成功落盘到主工作区并清理 worktree
    await rpc.request(METHODS.WorkspaceSyncDirty, { files: [] });
    const merged = await rpc.request<{
      ok: boolean;
      cleanedUp: boolean;
      mergedFiles: string[];
    }>(METHODS.WorktreeMerge, { sessionId: created.sessionId, strategy: 'squash' });
    expect(merged.ok).toBe(true);
    expect(merged.cleanedUp).toBe(true);
    expect(merged.mergedFiles).toContain('hello.txt');
    expect(fs.readFileSync(targetFile, 'utf8')).not.toBe('PRIMARY_BASE\n');
    expect(await rpc.request<{ worktrees: unknown[] }>(METHODS.WorktreeList, {})).toEqual({
      worktrees: [],
    });
  }, 20_000);
});

describe('maxConcurrency 并发闸门（server.ts 真实 RPC 回归）', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      try {
        await fn();
      } catch (err) {
        // diffsonar-ignore: 清理测试服务器/临时目录失败不影响断言
        void err;
      }
    }
  });

  it('maxConcurrency = 1 时拦截第二会话并发并返回 Busy，首会话结束后恢复放行', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-srv-conc1-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const token = 'test-conc-1-token';
    const srv = await startDaemonServer({ token, workspaceRoot: tmpDir, agent: 'mock' });
    cleanups.push(() => srv.close());

    const rpc = await makeRpcClient(srv.port, token);
    cleanups.push(() => rpc.close());

    await rpc.request(METHODS.Initialize, {
      workspaceRoot: tmpDir,
      client: { name: 'vitest', version: '1.0' },
      capabilities: { maxConcurrency: 1 },
    });

    const s1 = await rpc.request<{ sessionId: string }>(METHODS.SessionCreate, {});
    const s2 = await rpc.request<{ sessionId: string }>(METHODS.SessionCreate, {});

    await rpc.request(METHODS.SessionSend, { sessionId: s1.sessionId, prompt: 'danger' });
    const approvalEv = await rpc.waitEvent(
      (m, p) => m === EVENTS.ApprovalRequest && p.sessionId === s1.sessionId,
    );

    await expect(
      rpc.request(METHODS.SessionSend, { sessionId: s2.sessionId, prompt: 'hello' }),
    ).rejects.toMatchObject({
      code: ERROR_CODES.Busy,
      message: expect.stringContaining('并发会话数已达上限 1'),
    });

    await rpc.request(METHODS.ApprovalRespond, {
      sessionId: s1.sessionId,
      approvalId: String(approvalEv.params.approvalId),
      approved: false,
    });
    await rpc.waitEvent((m, p) => m === EVENTS.SessionEnded && p.sessionId === s1.sessionId);

    const resumed = await rpc.request<{ sessionId: string; accepted: boolean }>(
      METHODS.SessionSend,
      { sessionId: s2.sessionId, prompt: 'hello' },
    );
    expect(resumed).toEqual({ sessionId: s2.sessionId, accepted: true });
    await rpc.waitEvent((m, p) => m === EVENTS.SessionEnded && p.sessionId === s2.sessionId);
  });

  it('maxConcurrency = 0（不限制）时允许多会话并发', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-srv-conc0-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const token = 'test-conc-0-token';
    const srv = await startDaemonServer({ token, workspaceRoot: tmpDir, agent: 'mock' });
    cleanups.push(() => srv.close());

    const rpc = await makeRpcClient(srv.port, token);
    cleanups.push(() => rpc.close());

    await rpc.request(METHODS.Initialize, {
      workspaceRoot: tmpDir,
      client: { name: 'vitest', version: '1.0' },
      capabilities: { maxConcurrency: 0 },
    });

    const s1 = await rpc.request<{ sessionId: string }>(METHODS.SessionCreate, {});
    const s2 = await rpc.request<{ sessionId: string }>(METHODS.SessionCreate, {});

    await rpc.request(METHODS.SessionSend, { sessionId: s1.sessionId, prompt: 'danger' });
    await rpc.waitEvent((m, p) => m === EVENTS.ApprovalRequest && p.sessionId === s1.sessionId);

    const res2 = await rpc.request<{ sessionId: string; accepted: boolean }>(METHODS.SessionSend, {
      sessionId: s2.sessionId,
      prompt: 'hello',
    });
    expect(res2).toEqual({ sessionId: s2.sessionId, accepted: true });
    await rpc.waitEvent((m, p) => m === EVENTS.SessionEnded && p.sessionId === s2.sessionId);

    await rpc.request(METHODS.SessionCancel, { sessionId: s1.sessionId });
    await rpc.waitEvent((m, p) => m === EVENTS.SessionEnded && p.sessionId === s1.sessionId);
  });
});

describe('Spec 007：services.list 实时服务注册表 RPC 与生命周期释放', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      try {
        await fn();
      } catch (err) {
        // diffsonar-ignore: 清理测试服务器/临时目录失败不影响断言
        void err;
      }
    }
  });

  it('services.list 返回真实核心服务与自定义 ToolSlot / ContextSlot / LifecycleHookSlot，且 close() 触发 disposeAll()', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-srv-reg-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const disposed: string[] = [];
    const registry = new ServiceRegistry();
    registry.registerService(
      'custom-cache',
      { ready: true },
      { kind: 'core', status: 'ready', description: '测试自定义服务' },
      () => {
        disposed.push('custom-cache');
      },
    );
    registry.registerTool({
      name: 'lookup_ticket',
      readOnly: true,
      definition: {
        name: 'lookup_ticket',
        description: '查询工单详情',
        parameters: { type: 'object', properties: {} },
      },
      handler: async () => ({ ok: true, text: 'ticket-1' }),
    });
    registry.registerContextProvider({
      name: 'custom-env',
      priority: 10,
      provide: () => 'ENV=test',
    });
    registry.registerHook({
      name: 'audit-metrics',
      afterTool: () => {},
    });

    const token = 'test-services-list-token';
    const srv = await startDaemonServer({
      token,
      workspaceRoot: tmpDir,
      agent: 'mock',
      serviceRegistry: registry,
    });
    cleanups.push(() => srv.close());

    expect(srv.serviceRegistry).toBe(registry);

    const rpc = await makeRpcClient(srv.port, token);
    cleanups.push(() => rpc.close());

    const snap = await rpc.request<ServicesListResult>(METHODS.ServicesList, {});
    const serviceNames = snap.services.map((s) => s.name);
    for (const coreName of [
      'sessions',
      'trajectory',
      'trust',
      'memory',
      'snapshots',
      'repoMap',
      'worktree',
      'sandbox',
      'custom-cache',
    ]) {
      expect(serviceNames).toContain(coreName);
    }

    const worktreeSvc = snap.services.find((s) => s.name === 'worktree');
    expect(worktreeSvc?.kind).toBe('core');
    expect(worktreeSvc?.status).toBe('disabled');

    const sandboxSvc = snap.services.find((s) => s.name === 'sandbox');
    expect(sandboxSvc?.kind).toBe('core');
    expect(['ready', 'degraded']).toContain(sandboxSvc?.status);
    expect(Array.isArray(sandboxSvc?.meta?.warnings)).toBe(true);

    expect(snap.tools).toEqual([{ name: 'lookup_ticket', readOnly: true }]);
    expect(snap.contextProviders).toEqual(['custom-env']);
    expect(snap.hooks).toEqual(['audit-metrics']);

    rpc.close();
    await srv.close();
    expect(disposed).toEqual(['custom-cache']);
    expect(registry.hasService('sessions')).toBe(false);
    expect(registry.hasService('trajectory')).toBe(false);
    // 幂等关闭不抛错
    await expect(srv.close()).resolves.toBeUndefined();
  });

  it('在单根 Git 仓库内启动时 worktree 核心服务状态为 ready', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-srv-reg-git-'));
    cleanups.push(() => fs.rmSync(repo, { recursive: true, force: true }));
    execFileSync('git', ['init'], { cwd: repo, windowsHide: true });

    const token = 'test-services-git-token';
    const srv = await startDaemonServer({ token, workspaceRoot: repo, agent: 'mock' });
    cleanups.push(() => srv.close());

    const rpc = await makeRpcClient(srv.port, token);
    cleanups.push(() => rpc.close());

    const snap = await rpc.request<ServicesListResult>(METHODS.ServicesList, {});
    const worktreeSvc = snap.services.find((s) => s.name === 'worktree');
    expect(worktreeSvc).toMatchObject({ name: 'worktree', kind: 'core', status: 'ready' });
  });

  it('带 .codehelm/hooks.json 启动 daemon 时 services.list 包含已注册钩子与 declarativeHooks 描述符', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-srv-hooks-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const hooksDir = path.join(tmpDir, '.codehelm');
    fs.mkdirSync(hooksDir, { recursive: true });
    fs.writeFileSync(
      path.join(hooksDir, 'hooks.json'),
      JSON.stringify({
        hooks: [
          {
            name: 'post-edit-lint',
            event: 'afterTool',
            toolMatch: 'edit_*',
            command: 'npm run lint',
          },
          {
            name: 'blocked-compound',
            event: 'afterTool',
            command: 'git status && echo evil',
          },
        ],
      }),
      'utf8',
    );

    const token = 'test-services-hooks-token';
    const srv = await startDaemonServer({ token, workspaceRoot: tmpDir, agent: 'mock' });
    cleanups.push(() => srv.close());

    const rpc = await makeRpcClient(srv.port, token);
    cleanups.push(() => rpc.close());

    const snap = await rpc.request<ServicesListResult>(METHODS.ServicesList, {});
    expect(snap.hooks).toContain('post-edit-lint');
    expect(snap.hooks).not.toContain('blocked-compound');

    const hookSvc = snap.services.find((s) => s.name === 'declarativeHooks');
    expect(hookSvc).toMatchObject({
      name: 'declarativeHooks',
      kind: 'hook',
      status: 'degraded',
      meta: {
        source: '.codehelm/hooks.json',
        count: 1,
      },
    });
    expect(Array.isArray(hookSvc?.meta?.warnings)).toBe(true);
    expect((hookSvc?.meta?.warnings as string[]).length).toBe(1);
    expect((hookSvc?.meta?.warnings as string[])[0]).toContain('blocked-compound');
  });

  it('hooks.reload RPC 支持热重载，且 addWorkspaceRoot 切换工作区时自动替换声明式钩子', async () => {
    const wsA = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-hooks-a-'));
    const wsB = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-hooks-b-'));
    cleanups.push(() => fs.rmSync(wsA, { recursive: true, force: true }));
    cleanups.push(() => fs.rmSync(wsB, { recursive: true, force: true }));

    fs.mkdirSync(path.join(wsA, '.codehelm'), { recursive: true });
    fs.writeFileSync(
      path.join(wsA, '.codehelm', 'hooks.json'),
      JSON.stringify({
        hooks: [{ name: 'hook-a1', event: 'afterTool', command: 'node --version' }],
      }),
      'utf8',
    );
    fs.mkdirSync(path.join(wsB, '.codehelm'), { recursive: true });
    fs.writeFileSync(
      path.join(wsB, '.codehelm', 'hooks.json'),
      JSON.stringify({
        hooks: [{ name: 'hook-b1', event: 'onSessionEnd', command: 'git status' }],
      }),
      'utf8',
    );

    const token = 'test-hooks-reload-token';
    const srv = await startDaemonServer({ token, workspaceRoot: wsA, agent: 'mock' });
    cleanups.push(() => srv.close());

    const rpc = await makeRpcClient(srv.port, token);
    cleanups.push(() => rpc.close());

    const initSnap = await rpc.request<ServicesListResult>(METHODS.ServicesList, {});
    expect(initSnap.hooks).toEqual(['hook-a1']);

    // 原地修改 wsA/.codehelm/hooks.json 后调用 hooks.reload 热更新
    fs.writeFileSync(
      path.join(wsA, '.codehelm', 'hooks.json'),
      JSON.stringify({
        hooks: [{ name: 'hook-a2', event: 'afterTool', command: 'git status' }],
      }),
      'utf8',
    );
    const reloaded = await rpc.request<HooksReloadResult>(METHODS.HooksReload, {});
    expect(reloaded.count).toBe(1);
    expect(reloaded.hooks).toEqual(['hook-a2']);

    const afterReload = await rpc.request<ServicesListResult>(METHODS.ServicesList, {});
    expect(afterReload.hooks).toEqual(['hook-a2']);

    // 切换主工作区到 wsB 自动重载为 hook-b1，无旧钩子残留
    srv.addWorkspaceRoot?.(wsB);
    const afterSwitch = await rpc.request<ServicesListResult>(METHODS.ServicesList, {});
    expect(afterSwitch.hooks).toEqual(['hook-b1']);
  });
});

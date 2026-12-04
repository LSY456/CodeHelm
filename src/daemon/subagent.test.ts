import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { ChatCompletionResult, ChatMessage, ChatModel, ChatStreamOptions } from './model';
import { READONLY_TOOL_NAMES } from './planMode';
import { RepoMapIndex } from './repoMap';
import { runReadOnlySubagent, SUBAGENT_READONLY_TOOLS } from './subagent';

const tmpDirs: string[] = [];

function makeTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-subagent-'));
  tmpDirs.push(dir);
  return dir;
}

function writeWsFile(root: string, rel: string, content: string): string {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

function createScriptedModel(
  handlers: Array<
    (
      messages: ChatMessage[],
      opts?: ChatStreamOptions,
    ) => Promise<ChatCompletionResult> | ChatCompletionResult
  >,
): { model: ChatModel; calls: Array<{ messages: ChatMessage[]; opts?: ChatStreamOptions }> } {
  const calls: Array<{ messages: ChatMessage[]; opts?: ChatStreamOptions }> = [];
  let idx = 0;
  const model: ChatModel = {
    async chat(messages: ChatMessage[], opts?: ChatStreamOptions): Promise<ChatCompletionResult> {
      calls.push({ messages: messages.map((m) => ({ ...m })), opts });
      const fn = handlers[idx++];
      if (!fn) throw new Error(`ScriptedModel 收到预期之外的第 ${idx} 次调用`);
      return await fn(messages, opts);
    },
  };
  return { model, calls };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      // diffsonar-ignore: 临时测试目录清理失败不影响断言
      void err;
    }
  }
});

describe('SUBAGENT_READONLY_TOOLS：硬性只读隔离', () => {
  it('仅暴露五种只读工具，绝不含写盘/命令执行/递归子代理工具', () => {
    const names = SUBAGENT_READONLY_TOOLS.map((t) => t.name);
    expect(names.sort()).toEqual([...READONLY_TOOL_NAMES].sort());
    for (const forbidden of [
      'write_file',
      'apply_patch',
      'bash_execute',
      'remember',
      'run_subagent',
      'todo_write',
    ]) {
      expect(names).not.toContain(forbidden);
    }
  });
});

describe('runReadOnlySubagent：多轮只读检索与安全护栏', () => {
  it('支持多轮原生 tool_calls 只读检索（list_dir / grep / glob / repo_map / read_file）并汇总', async () => {
    const root = makeTempWorkspace();
    writeWsFile(
      root,
      'src/auth.ts',
      [
        'export function verifyToken(token: string): boolean {',
        '  return token.startsWith("ok_");',
        '}',
      ].join('\n'),
    );
    writeWsFile(root, 'src/index.ts', 'export { verifyToken } from "./auth";\n');

    const observedTools: Array<{ tool: string; input: Record<string, unknown> }> = [];

    const { model, calls } = createScriptedModel([
      // 第 1 轮：list_dir + repo_map
      () => ({
        reasoning: '',
        content: '',
        toolCalls: [
          { id: 'c1', tool: 'list_dir', input: { path: 'src' } },
          { id: 'c2', tool: 'repo_map', input: { path: 'src' } },
        ],
      }),
      // 第 2 轮：grep + glob + read_file(startLine/endLine)
      (msgs) => {
        const lastTools = msgs.filter((m) => m.role === 'tool').map((m) => String(m.content));
        expect(lastTools.some((t) => t.includes('auth.ts'))).toBe(true);
        expect(lastTools.some((t) => t.includes('fn verifyToken'))).toBe(true);
        return {
          reasoning: '',
          content: '',
          toolCalls: [
            { id: 'c3', tool: 'grep', input: { pattern: 'verifyToken', path: 'src' } },
            { id: 'c4', tool: 'glob', input: { pattern: '*.ts', path: 'src' } },
            {
              id: 'c5',
              tool: 'read_file',
              input: { path: 'src/auth.ts', startLine: 1, endLine: 3 },
            },
          ],
        };
      },
      // 第 3 轮：给出最终总结
      (msgs) => {
        const readRes = msgs.find(
          (m) =>
            m.role === 'tool' && typeof m.content === 'string' && m.content.includes('startsWith'),
        );
        expect(readRes).toBeDefined();
        return {
          reasoning: '',
          content: '结论：verifyToken 定义于 src/auth.ts L1-L3，校验 token 是否以 ok_ 开头。',
        };
      },
    ]);

    const res = await runReadOnlySubagent({
      task: '查找 verifyToken 的定义与实现逻辑',
      focusPath: 'src',
      model,
      workspaceRoot: root,
      repoMapIndex: new RepoMapIndex([root]),
      onToolCall: (tool, input) => observedTools.push({ tool, input }),
    });

    expect(res.ok).toBe(true);
    expect(res.rounds).toBe(3);
    expect(res.toolCalls).toBe(5);
    expect(res.summary).toContain('verifyToken');
    expect(res.durationMs).toBeGreaterThanOrEqual(0);
    expect(observedTools.map((x) => x.tool)).toEqual([
      'list_dir',
      'repo_map',
      'grep',
      'glob',
      'read_file',
    ]);
    // 每一轮传给模型的 tools 都是 SUBAGENT_READONLY_TOOLS
    expect(calls[0].opts?.tools).toEqual(SUBAGENT_READONLY_TOOLS);
  });

  it('兼容 fenced 文本 toolcall 兜底解析', async () => {
    const root = makeTempWorkspace();
    writeWsFile(root, 'README.md', '# Demo Project\nHello Subagent\n');

    const { model } = createScriptedModel([
      () => ({
        reasoning: '',
        content:
          '先读一下 README：\n```toolcall\n{"tool":"read_file","input":{"path":"README.md"}}\n```',
      }),
      (msgs) => {
        const toolMsg = msgs.find((m) => m.role === 'tool');
        expect(String(toolMsg?.content)).toContain('Hello Subagent');
        return {
          reasoning: '',
          content: 'README 包含 Hello Subagent。',
        };
      },
    ]);

    const res = await runReadOnlySubagent({
      task: '读取 README 内容',
      model,
      workspaceRoot: root,
    });

    expect(res.ok).toBe(true);
    expect(res.rounds).toBe(2);
    expect(res.toolCalls).toBe(1);
    expect(res.summary).toBe('README 包含 Hello Subagent。');
  });

  it('fail-closed 拦截越权工具调用（write_file / bash_execute / run_subagent），绝不写盘', async () => {
    const root = makeTempWorkspace();
    const targetFile = path.join(root, 'pwned.txt');

    const { model } = createScriptedModel([
      () => ({
        reasoning: '',
        content: '',
        toolCalls: [
          { id: 'bad1', tool: 'write_file', input: { path: targetFile, content: 'hacked' } },
          { id: 'bad2', tool: 'bash_execute', input: { command: 'echo pwned' } },
          { id: 'bad3', tool: 'run_subagent', input: { task: 'recurse' } },
        ],
      }),
      (msgs) => {
        const toolMsgs = msgs.filter((m) => m.role === 'tool').map((m) => String(m.content));
        expect(toolMsgs).toHaveLength(3);
        expect(toolMsgs[0]).toContain('禁止调用非只读工具');
        expect(toolMsgs[1]).toContain('禁止调用非只读工具');
        expect(toolMsgs[2]).toContain('禁止调用非只读工具');
        return {
          reasoning: '',
          content: '已确认无法执行写入操作，按只读约束结束。',
        };
      },
    ]);

    const res = await runReadOnlySubagent({
      task: '测试越权拦截',
      model,
      workspaceRoot: root,
    });

    expect(res.ok).toBe(true);
    expect(res.toolCalls).toBe(3);
    expect(fs.existsSync(targetFile)).toBe(false);
    expect(res.summary).toContain('只读约束');
  });

  it('轮次耗尽时发起一次无 tools 的收束调用，并按 maxSummaryChars 安全截断', async () => {
    const root = makeTempWorkspace();
    writeWsFile(root, 'a.ts', 'export const a = 1;\n');

    const { model, calls } = createScriptedModel([
      // 第 1 轮（maxRounds=2）
      () => ({
        reasoning: '',
        content: '',
        toolCalls: [{ id: 'c1', tool: 'list_dir', input: {} }],
      }),
      // 第 2 轮（轮次耗尽）
      () => ({
        reasoning: '',
        content: '',
        toolCalls: [{ id: 'c2', tool: 'read_file', input: { path: 'a.ts' } }],
      }),
      // 收束调用：不带 tools
      (_msgs, opts) => {
        expect(opts?.tools).toBeUndefined();
        return {
          reasoning: '',
          content: '收束总结：' + 'X'.repeat(200),
        };
      },
    ]);

    const res = await runReadOnlySubagent({
      task: '分析目录',
      maxRounds: 2,
      maxSummaryChars: 40,
      model,
      workspaceRoot: root,
    });

    expect(res.ok).toBe(true);
    expect(res.rounds).toBe(2);
    expect(res.toolCalls).toBe(2);
    expect(calls).toHaveLength(3);
    expect(calls[2].opts?.tools).toBeUndefined();
    expect(res.summary.length).toBeLessThanOrEqual(40);
    expect(res.summary.endsWith('…（已截断）')).toBe(true);
  });

  it('支持 AbortSignal 预先取消与运行中途取消', async () => {
    const root = makeTempWorkspace();

    // 1. 预先已取消：不触发任何模型调用
    const preAborted = new AbortController();
    preAborted.abort();
    const { model: unusedModel, calls: unusedCalls } = createScriptedModel([]);
    const res1 = await runReadOnlySubagent({
      task: '不应执行',
      model: unusedModel,
      workspaceRoot: root,
      signal: preAborted.signal,
    });
    expect(res1.ok).toBe(false);
    expect(res1.canceled).toBe(true);
    expect(res1.rounds).toBe(0);
    expect(unusedCalls).toHaveLength(0);

    // 2. 中途取消：模型调用时响应 signal 抛出 AbortError
    const midController = new AbortController();
    const { model: abortModel } = createScriptedModel([
      (_msgs, opts) => {
        midController.abort();
        if (opts?.signal?.aborted) {
          const err = new Error('aborted');
          err.name = 'AbortError';
          throw err;
        }
        return { reasoning: '', content: 'never' };
      },
    ]);
    const res2 = await runReadOnlySubagent({
      task: '中途取消测试',
      model: abortModel,
      workspaceRoot: root,
      signal: midController.signal,
    });
    expect(res2.ok).toBe(false);
    expect(res2.canceled).toBe(true);
  });

  it('空 task 直接返回错误而不调用模型', async () => {
    const root = makeTempWorkspace();
    const { model, calls } = createScriptedModel([]);
    const res = await runReadOnlySubagent({
      task: '   ',
      model,
      workspaceRoot: root,
    });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('不能为空');
    expect(calls).toHaveLength(0);
  });
});

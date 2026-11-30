import { describe, expect, it, vi } from 'vitest';
import {
  carryCompactionSummary,
  compactMessagesDeterministic,
  compactMessagesWithBudget,
  CONTEXT_COMPACTION_END_MARKER,
  CONTEXT_TRIM_NOTICE_PREFIX,
  estimateMessageTokens,
  MAX_COMPACTION_SUMMARY_CHARS,
} from './contextCompaction';
import { ChatMessage, ChatModel, contentToText } from './model';

function makeRound(
  id: string,
  toolName: string,
  args: Record<string, unknown>,
  result: string,
  assistantNote = '',
): ChatMessage[] {
  return [
    {
      role: 'assistant',
      content: assistantNote || `正在处理 ${id}`,
      toolCalls: [{ id: `tc_${id}`, tool: toolName, input: args }],
    },
    {
      role: 'tool',
      toolCallId: `tc_${id}`,
      content: result,
    },
  ];
}

describe('compactMessagesDeterministic：确定性结构化压缩', () => {
  it('保留被移出轮次的已读文件、补丁状态、命令结果与阶段进展，且严格压到预算内', () => {
    const bigPayload = 'x'.repeat(600);
    const msgs: ChatMessage[] = [
      { role: 'system', content: 'SYSTEM_BASE' },
      { role: 'user', content: '请排查 auth 模块并修复单测' },
      ...makeRound(
        '1',
        'read_file',
        { path: 'src/auth/login.ts', startLine: 10, endLine: 40 },
        bigPayload,
        '先检查登录逻辑',
      ),
      ...makeRound(
        '2',
        'apply_patch',
        { path: 'src/auth/login.ts' },
        '补丁已应用到 src/auth/login.ts\n' + bigPayload,
        '修复空指针',
      ),
      ...makeRound(
        '3',
        'bash_execute',
        { command: 'npm test' },
        'FAIL src/auth/login.test.ts: expected 200\n' + bigPayload,
        '运行单测验证',
      ),
      ...makeRound('4', 'read_file', { path: 'src/auth/login.test.ts' }, '最新一轮结果'),
    ];

    const budget = 350;
    const out = compactMessagesDeterministic(msgs, budget);
    expect(out.compacted).toBe(true);
    expect(out.mode).toBe('deterministic');
    expect(out.evictedUnits).toBeGreaterThanOrEqual(2);
    expect(out.tokensAfter).toBeLessThanOrEqual(budget);

    const sys = contentToText(out.messages[0].content);
    expect(sys).toContain(CONTEXT_TRIM_NOTICE_PREFIX);
    expect(sys).toContain(CONTEXT_COMPACTION_END_MARKER);
    expect(sys).toContain('src/auth/login.ts');
    expect(sys).toContain('已应用');
    // 最近一轮保持完整配对（assistant + tool 均在）
    expect(out.messages[out.messages.length - 2].role).toBe('assistant');
    expect(out.messages[out.messages.length - 1].role).toBe('tool');
  });

  it('绝不删除 pinned 消息，且不会在全 pinned 场景死循环', () => {
    const msgs: ChatMessage[] = [
      { role: 'system', content: 'SYS' },
      { role: 'user', content: 'USER' },
      ...makeRound('old', 'read_file', { path: 'src/old.ts' }, 'y'.repeat(1000)),
      { role: 'assistant', content: '【已批准计划】第 1 步改 A，第 2 步改 B', pinned: true },
      { role: 'user', content: '计划已获批准，请开始执行', pinned: true },
      ...makeRound('new', 'read_file', { path: 'src/new.ts' }, 'ok'),
    ];

    const out = compactMessagesDeterministic(msgs, 180);
    expect(out.compacted).toBe(true);
    expect(out.messages.some((m) => contentToText(m.content).includes('【已批准计划】'))).toBe(
      true,
    );
    expect(out.messages.some((m) => contentToText(m.content).includes('计划已获批准'))).toBe(true);

    // 全部可裁单元都 pinned 时安全返回原引用
    const allPinned: ChatMessage[] = [
      { role: 'system', content: 'SYS' },
      { role: 'user', content: 'USER' },
      { role: 'assistant', content: 'PINNED_ONLY'.repeat(20), pinned: true },
    ];
    const stuck = compactMessagesDeterministic(allPinned, 10);
    expect(stuck.compacted).toBe(false);
    expect(stuck.messages).toBe(allPinned);
  });

  it('连续 10 次压缩保持幂等单块且不超过字符上限，并完整脱敏凭据', () => {
    const fakeApiKey = ['sk', '1234567890abcdefghijklmnop'].join('-');
    const fakeGhToken = ['ghp', '1234567890abcdefghij1234567890abcd'].join('_');
    let msgs: ChatMessage[] = [
      { role: 'system', content: 'SYS' },
      { role: 'user', content: '长任务' },
    ];

    for (let i = 1; i <= 10; i++) {
      msgs = [
        ...msgs,
        ...makeRound(
          String(i),
          'bash_execute',
          { command: `curl -H "Authorization: Bearer secret_tok_${i}"` },
          `${fakeApiKey} password="my_pw_${i}" ` + 'z'.repeat(450),
          `第 ${i} 轮排查 token=${fakeGhToken}`,
        ),
      ];
      const out = compactMessagesDeterministic(msgs, 500);
      msgs = out.messages;
    }

    const sys = contentToText(msgs[0].content);
    // 只有一个裁剪标记块，不随轮次堆叠
    expect(sys.split(CONTEXT_TRIM_NOTICE_PREFIX).length - 1).toBe(1);
    expect(sys.length).toBeLessThanOrEqual(MAX_COMPACTION_SUMMARY_CHARS + 50);
    // 敏感凭据已被脱敏
    expect(sys).not.toContain(fakeApiKey);
    expect(sys).not.toContain(fakeGhToken);
    expect(sys).not.toContain('my_pw_');
  });

  it('carryCompactionSummary 跨计划→执行阶段完整搬运摘要块', () => {
    const planSys: ChatMessage = {
      role: 'system',
      content:
        'PLAN_SYSTEM\n' +
        `${CONTEXT_TRIM_NOTICE_PREFIX}更早的对话已压缩为结构化工作摘要：\n- 已检查文件：src/a.ts\n${CONTEXT_COMPACTION_END_MARKER}`,
    };
    const execBase: ChatMessage = { role: 'system', content: 'EXEC_SYSTEM' };
    const carried = carryCompactionSummary(execBase, planSys);
    const text = contentToText(carried.content);
    expect(text).toContain('EXEC_SYSTEM');
    expect(text).toContain('src/a.ts');
    expect(text).toContain(CONTEXT_COMPACTION_END_MARKER);
    expect(text).not.toContain('PLAN_SYSTEM');
  });
});

describe('compactMessagesWithBudget：auto 语义压缩、超时回退与 off 模式', () => {
  function buildLongSession(): ChatMessage[] {
    return [
      { role: 'system', content: 'SYS' },
      { role: 'user', content: '帮我重构 daemon' },
      ...makeRound('1', 'read_file', { path: 'src/a.ts' }, 'a'.repeat(500), '读了 a.ts'),
      ...makeRound('2', 'read_file', { path: 'src/b.ts' }, 'b'.repeat(500), '读了 b.ts'),
      ...makeRound('3', 'read_file', { path: 'src/c.ts' }, 'c'.repeat(500), '读了 c.ts'),
      ...makeRound('4', 'read_file', { path: 'src/d.ts' }, 'd'.repeat(500), '读了 d.ts'),
    ];
  }

  it('auto 模式达到 80% 水位时调用模型生成语义摘要，脱敏输出并上报用量', async () => {
    const fakeApiKey = ['sk', '1234567890abcdefghijklmnop'].join('-');
    const msgs = buildLongSession();
    const total = estimateMessageTokens(msgs);
    const budget = Math.ceil(total / 0.85); // 当前处于 ~85% 水位（>= 80% 且 <= 100%）

    const fakeModel: ChatModel = {
      chat: vi.fn(async () => ({
        reasoning: '',
        content: `- **已检查文件**：src/a.ts；src/b.ts\n* 关键结论：发现 ${fakeApiKey} 泄露点`,
      })),
    };

    const out = await compactMessagesWithBudget(msgs, {
      mode: 'auto',
      maxTokens: budget,
      model: fakeModel,
    });
    expect(out.compacted).toBe(true);
    expect(out.mode).toBe('semantic');
    expect(out.fallback).toBe(false);
    expect(out.evictedUnits).toBe(2);
    expect(out.compactionUsage?.total).toBeGreaterThan(0);
    expect(out.compactionUsage?.estimated).toBe(true);
    expect(fakeModel.chat).toHaveBeenCalledTimes(1);
    const sys = contentToText(out.messages[0].content);
    expect(sys).toContain('src/a.ts；src/b.ts');
    expect(sys).not.toContain(fakeApiKey);

    // 二次确定性压缩时，此前语义摘要里的加粗槽位与自由要点都必须保留，不能静默丢失
    const extended: ChatMessage[] = [
      ...out.messages,
      ...makeRound('5', 'read_file', { path: 'src/e.ts' }, 'e'.repeat(800), '读了 e.ts'),
    ];
    const second = compactMessagesDeterministic(extended, 350);
    expect(second.compacted).toBe(true);
    const sysAfter = contentToText(second.messages[0].content);
    expect(sysAfter).toContain('src/a.ts');
    expect(sysAfter).toContain('关键结论：发现');
  });

  it('高水位语义摘要若反而比被移出轮次更长，绝不反向膨胀上下文', async () => {
    const shortMsgs: ChatMessage[] = [
      { role: 'system', content: 'SYS' },
      { role: 'user', content: '短任务' },
      ...makeRound('1', 'read_file', { path: 'a.ts' }, 'ok', '读 a'),
      ...makeRound('2', 'read_file', { path: 'b.ts' }, 'ok', '读 b'),
      ...makeRound('3', 'read_file', { path: 'c.ts' }, 'ok', '读 c'),
    ];
    const total = estimateMessageTokens(shortMsgs);
    const budget = Math.ceil(total / 0.85);

    const verboseModel: ChatModel = {
      chat: vi.fn(async () => ({
        reasoning: '',
        content: '- 关键进展：' + '这是一段极其冗长且毫无精简效果的重复描述。'.repeat(40),
      })),
    };

    const out = await compactMessagesWithBudget(shortMsgs, {
      mode: 'auto',
      maxTokens: budget,
      model: verboseModel,
    });
    expect(out.tokensAfter).toBeLessThanOrEqual(out.tokensBefore);
  });

  it('语义摘要超时或抛错时自动回退到本地确定性压缩且标记 fallback=true', async () => {
    const msgs = buildLongSession();
    const failingModel: ChatModel = {
      chat: vi.fn(async () => {
        throw new Error('upstream timeout');
      }),
    };

    const out = await compactMessagesWithBudget(msgs, {
      mode: 'auto',
      maxTokens: 350,
      model: failingModel,
    });
    expect(out.compacted).toBe(true);
    expect(out.mode).toBe('deterministic');
    expect(out.fallback).toBe(true);
    expect(out.tokensAfter).toBeLessThanOrEqual(350);
    expect(contentToText(out.messages[0].content)).toContain('src/a.ts');
  });

  it('forceDeterministic=true（HTTP 413 紧急降级）绝不发起额外模型调用', async () => {
    const msgs = buildLongSession();
    const spyModel: ChatModel = {
      chat: vi.fn(async () => ({ reasoning: '', content: '不应被调用' })),
    };

    const out = await compactMessagesWithBudget(msgs, {
      mode: 'auto',
      maxTokens: 350,
      model: spyModel,
      forceDeterministic: true,
    });
    expect(spyModel.chat).not.toHaveBeenCalled();
    expect(out.compacted).toBe(true);
    expect(out.mode).toBe('deterministic');
  });

  it('off 模式在未超预算时不压缩，超预算时退回轻量单行裁剪', async () => {
    const msgs = buildLongSession();
    const under = await compactMessagesWithBudget(msgs, {
      mode: 'off',
      maxTokens: 50_000,
    });
    expect(under.compacted).toBe(false);
    expect(under.messages).toBe(msgs);

    const over = await compactMessagesWithBudget(msgs, {
      mode: 'off',
      maxTokens: 300,
    });
    expect(over.compacted).toBe(true);
    expect(contentToText(over.messages[0].content)).not.toContain(CONTEXT_COMPACTION_END_MARKER);
    expect(contentToText(over.messages[0].content)).toContain(CONTEXT_TRIM_NOTICE_PREFIX);
  });
});

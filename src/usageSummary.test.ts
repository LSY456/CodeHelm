import { describe, expect, it } from 'vitest';
import { emptyUsageSummary, formatTokens, summarizeTrajectory } from './usageSummary';
import type { EventTrajectory } from '../shared/protocol';

/** 迹线记录的必填骨架（聚合只关心可选字段，其余给个真实形状的占位） */
function rec(partial: Partial<EventTrajectory>): EventTrajectory {
  return {
    sessionId: 'sess_t',
    step: 1,
    kind: 'system',
    detail: '',
    ts: 1700000000000,
    ...partial,
  };
}

const modelCall = (total: number, estimated = true) =>
  rec({
    kind: 'system',
    detail: `model 调用（约 ${total} token）`,
    tokens: { prompt: total - 10, completion: 10, total, estimated },
  });

describe('summarizeTrajectory', () => {
  it('没有记录时给出全零且不声称"估算"（没有数就没有口径）', () => {
    expect(summarizeTrajectory([])).toEqual(emptyUsageSummary());
    expect(summarizeTrajectory([]).estimated).toBe(false);
    // 非数组（旧 daemon / 脏数据）与空数组同一条路
    expect(summarizeTrajectory(undefined as unknown as EventTrajectory[]).calls).toBe(0);
  });

  it('累加模型调用用量，并单独统计调用次数', () => {
    const s = summarizeTrajectory([modelCall(1000), modelCall(500)]);
    expect(s.calls).toBe(2);
    expect(s.total).toBe(1500);
    expect(s.prompt).toBe(990 + 490);
    expect(s.completion).toBe(20);
    expect(s.estimated).toBe(true);
  });

  it('只要有一条明确是精确计数，就不再标"估算"', () => {
    expect(summarizeTrajectory([modelCall(100), modelCall(200, false)]).estimated).toBe(false);
  });

  it('工具调用/失败/平均耗时只认结构化字段', () => {
    const s = summarizeTrajectory([
      rec({ kind: 'tool', ok: true, durationMs: 100 }),
      rec({ kind: 'tool', ok: false, durationMs: 300, errorKind: 'timeout' }),
      // 没有 durationMs 的工具记录不参与平均，但仍计入调用次数
      rec({ kind: 'tool', ok: true }),
    ]);
    expect(s.tools.calls).toBe(3);
    expect(s.tools.failures).toBe(1);
    expect(s.tools.avgMs).toBe(200);
  });

  it('没有任何带耗时的工具记录时平均值为 null，而不是 0', () => {
    // 0ms 是"很快"，null 是"不知道" —— 混为一谈会让面板给出一个假的性能结论
    const s = summarizeTrajectory([rec({ kind: 'tool', ok: true })]);
    expect(s.tools.avgMs).toBeNull();
  });

  it('审批请求与拒绝分开数：请求记录不带 ok', () => {
    const s = summarizeTrajectory([
      rec({ kind: 'approval', detail: 'approval.request bash_execute', tool: 'bash_execute' }),
      rec({ kind: 'approval', detail: 'approval.respond approved', ok: true }),
      rec({ kind: 'approval', detail: 'approval.request bash_execute', tool: 'bash_execute' }),
      rec({
        kind: 'approval',
        detail: 'approval.respond rejected',
        ok: false,
        errorKind: 'approval-denied',
      }),
    ]);
    expect(s.approvals.requested).toBe(2);
    expect(s.approvals.denied).toBe(1);
  });

  it('失败分类按次数降序，同次数按名称升序（顺序稳定，不靠插入顺序）', () => {
    const s = summarizeTrajectory([
      rec({ kind: 'tool', ok: false, errorKind: 'exec-failed' }),
      rec({ kind: 'tool', ok: false, errorKind: 'timeout' }),
      rec({ kind: 'tool', ok: false, errorKind: 'exec-failed' }),
      rec({ kind: 'tool', ok: false, errorKind: 'approval-denied' }),
    ]);
    expect(s.errorKinds).toEqual([
      { kind: 'exec-failed', count: 2 },
      { kind: 'approval-denied', count: 1 },
      { kind: 'timeout', count: 1 },
    ]);
  });

  it('旧记录（只有基础字段）不参与任何统计，也不被当成失败', () => {
    const s = summarizeTrajectory([
      rec({ kind: 'reasoning', detail: '思考中' }),
      rec({ kind: 'message', detail: '回答' }),
      rec({ kind: 'tool', detail: 'read_file' }), // 无 ok：既不算成功也不算失败
    ]);
    expect(s.calls).toBe(0);
    expect(s.tools.calls).toBe(1);
    expect(s.tools.failures).toBe(0);
    expect(s.errorKinds).toEqual([]);
    expect(s.estimated).toBe(false);
  });

  it('负数与非法 token 被忽略（不让脏记录把总量算成负数）', () => {
    const s = summarizeTrajectory([
      rec({ tokens: { prompt: -5, completion: 10, total: 5, estimated: true } }),
      { ...rec({}), tokens: { total: Number.NaN } },
    ]);
    expect(s.calls).toBe(1);
    expect(s.prompt).toBe(0);
    expect(s.total).toBe(5);
    expect(s.cached).toBe(0);
  });

  it('累加精确用量中的 cached 缓存命中数，并忽略非法 cached 值且兼容旧记录', () => {
    const withCached = (
      prompt: number,
      completion: number,
      total: number,
      cached: unknown,
      estimated = false,
    ) =>
      rec({
        tokens: { prompt, completion, total, estimated, cached } as EventTrajectory['tokens'],
      });

    const s = summarizeTrajectory([
      modelCall(100, true), // 旧记录：无 cached 字段
      withCached(200, 30, 230, 120, false),
      withCached(150, 20, 170, 80, false),
      withCached(50, 10, 60, -10, false),
      withCached(50, 10, 60, Number.NaN, false),
      withCached(50, 10, 60, 'invalid', false),
    ]);

    expect(s.calls).toBe(6);
    expect(s.cached).toBe(200);
    expect(s.estimated).toBe(false);
    expect(emptyUsageSummary().cached).toBe(0);
  });

  it('旧记录（无 estimated 与 cached 字段）保持按估算对待', () => {
    const legacy = rec({
      tokens: { prompt: 80, completion: 20, total: 100 },
    });
    const s = summarizeTrajectory([legacy]);
    expect(s.calls).toBe(1);
    expect(s.total).toBe(100);
    expect(s.cached).toBe(0);
    expect(s.estimated).toBe(true);
  });
});

describe('formatTokens', () => {
  it('千以下给原值，千以上保留一位小数', () => {
    expect(formatTokens(0)).toBe('0');
    expect(formatTokens(999)).toBe('999');
    expect(formatTokens(1000)).toBe('1k');
    expect(formatTokens(1234)).toBe('1.2k');
    expect(formatTokens(12_345)).toBe('12.3k');
  });

  it('百万以上折成 M，且 99.99 万会进位成 1M 而不是 1000k', () => {
    expect(formatTokens(999_999)).toBe('1M');
    expect(formatTokens(1_000_000)).toBe('1M');
    expect(formatTokens(2_500_000)).toBe('2.5M');
  });

  it('负数与 NaN 一律按 0（不显示 -5 或 NaN）', () => {
    expect(formatTokens(-100)).toBe('0');
    expect(formatTokens(Number.NaN)).toBe('0');
  });
});

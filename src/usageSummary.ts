/**
 * 会话用量 / 过程质量聚合（P2 成本面板）。
 *
 * **唯一来源是迹线**：`trajectory.record` 已经是审计数据并且**已经落盘**
 * （`.codehelm/trajectory/<sessionId>.jsonl`），其中的结构化字段（`tokens` / `ok` /
 * `durationMs` / `errorKind`）本就是为了聚合才加上的（P2-8）。因此这里不再新增协议、
 * 也不让 daemon 另算一份 —— 面板只是把同一条数据换个视角呈现。
 *
 * 刻意**不做**的两个指标：
 *
 *  · 「轮次耗尽次数」：`requestFinalAnswer()` 的触发原因只写在中文明文里
 *    （`工具调用已达上限（N 轮）` / 累计 token 预算已达上限），没有结构化标记。
 *    靠匹配中文文案统计，文案一改就静默归零 —— 那比不显示更糟。
 *  · 「回答质量分」：没有可靠口径。工具失败率、失败分类、审批拒绝数这些是**可观测的
 *    过程量**，能说明"这轮跑得顺不顺"；至于答得好不好，本地无法判定，不做假装。
 */
import type { EventTrajectory } from '../shared/protocol.ts';

/** 一次会话的用量与过程质量（全部来自迹线记录，不引入任何新采集点）。 */
export interface UsageSummary {
  /** 模型调用次数（迹线里带 `tokens` 的记录数） */
  calls: number;
  prompt: number;
  completion: number;
  total: number;
  /** 命中提示词缓存的 token 数（来自上游精确计数，无则 0） */
  cached: number;
  /**
   * `true` = 这份用量是**本地估算**，不是上游计费口径。
   *
   * 判定取"没有一条明确声明是精确值"：旧记录（无 `estimated` 字段）按估算对待 ——
   * 宁可多提示一句「估算」，也不能把估算值当账单展示。
   */
  estimated: boolean;
  tools: {
    calls: number;
    failures: number;
    /** 平均耗时（ms，四舍五入）；没有带 `durationMs` 的工具记录时为 null */
    avgMs: number | null;
  };
  approvals: { requested: number; denied: number };
  /** 失败分类分布（`errorKind` → 次数），按次数降序、同次数按名称升序 */
  errorKinds: Array<{ kind: string; count: number }>;
}

/** 空汇总：没有轨迹记录、或旧 daemon 不下发结构化字段时的形状。 */
export function emptyUsageSummary(): UsageSummary {
  return {
    calls: 0,
    prompt: 0,
    completion: 0,
    total: 0,
    cached: 0,
    estimated: false,
    tools: { calls: 0, failures: 0, avgMs: null },
    approvals: { requested: 0, denied: 0 },
    errorKinds: [],
  };
}

/**
 * 把一串迹线记录聚合成一次会话的用量与质量。
 *
 * 只读结构化字段，**不解析 `detail` 文本** —— `detail` 是给人读的原文，格式随时可能
 * 为了可读性而调整，拿它当数据源等于把展示文案变成合同。
 */
export function summarizeTrajectory(records: readonly EventTrajectory[]): UsageSummary {
  const out = emptyUsageSummary();
  if (!Array.isArray(records) || records.length === 0) return out;

  const kinds = new Map<string, number>();
  let toolMsTotal = 0;
  let toolMsCount = 0;
  let sawPrecise = false;

  for (const r of records) {
    if (!r || typeof r !== 'object') continue;

    // ---- 用量：带 tokens 的记录就是一次模型调用 ----
    const t = r.tokens;
    if (t && typeof t.total === 'number' && Number.isFinite(t.total) && t.total >= 0) {
      out.calls += 1;
      out.prompt += numberOr0(t.prompt);
      out.completion += numberOr0(t.completion);
      out.total += t.total;
      out.cached += numberOr0((t as { cached?: unknown }).cached);
      // 只有明确写了 false 才算"上游给了精确计数"
      if (t.estimated === false) sawPrecise = true;
    }

    // ---- 工具调用 ----
    if (r.kind === 'tool') {
      out.tools.calls += 1;
      if (r.ok === false) out.tools.failures += 1;
      if (typeof r.durationMs === 'number' && Number.isFinite(r.durationMs) && r.durationMs >= 0) {
        toolMsTotal += r.durationMs;
        toolMsCount += 1;
      }
    }

    // ---- 审批：请求记录不带 `ok`，响应记录带（`ok:false` + `errorKind:'approval-denied'`） ----
    if (r.kind === 'approval') {
      if (r.ok === undefined) out.approvals.requested += 1;
      else if (r.ok === false) out.approvals.denied += 1;
    }

    // ---- 失败分类 ----
    if (typeof r.errorKind === 'string' && r.errorKind) {
      kinds.set(r.errorKind, (kinds.get(r.errorKind) ?? 0) + 1);
    }
  }

  out.estimated = out.calls > 0 && !sawPrecise;
  out.tools.avgMs = toolMsCount > 0 ? Math.round(toolMsTotal / toolMsCount) : null;
  out.errorKinds = [...kinds.entries()]
    .map(([kind, count]) => ({ kind, count }))
    .sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind));

  return out;
}

/**
 * token 数量的紧凑写法（状态行 chip 只有几十像素宽）。
 *
 * 四舍五入到一位小数：估算值本身误差远大于 100，给出 `12,345` 这种精度是假精确。
 */
export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n < 1000) return String(Math.round(n));
  // 先算 k 再判进位：999_999 会算成 1000k，显示成「1000k」比「1M」既长又难读
  const k = Math.round(n / 100) / 10;
  if (k < 1000) return trimZero(k) + 'k';
  return trimZero(Math.round(n / 100_000) / 10) + 'M';
}

function trimZero(v: number): string {
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

function numberOr0(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

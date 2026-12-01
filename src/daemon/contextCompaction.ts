/**
 * 长会话上下文结构化自动压缩（Spec 001 / US2）。
 *
 * 设计要点：
 *  - 升级既有「裸丢弃最旧轮次」为「结构化工作记忆压缩」：将被移出窗口的 `assistant + tool*`
 *    轮次提炼为四类可追溯事实（已检查文件、文件改动与补丁、命令执行结果、关键进展），
 *    经 `redactSecrets` 脱敏后幂等地合入 `messages[0]` 的受限摘要块（≤ 2400 字符）；
 *  - 双层架构：
 *    1) 零延迟确定性本地压缩器（`compactMessagesDeterministic`）：零外部调用、永不失败，
 *       同时作为 `deterministic` 模式主引擎、HTTP 413 紧急降级通路、以及语义压缩失败的兜底；
 *    2) 高水位主动语义压缩（`compactMessagesWithBudget` 在 `auto` 模式下于 80% 水位触发）：
 *       保留最近 2 个完整可裁单元，对更旧单元发起 10s 超时、无工具的模型摘要请求；超时/报错/
 *       取消/空响应均静默回退到本地确定性压缩，绝不打断主流程；
 *  - 严守不变量：绝不丢弃 `[0]=system`、`[1]=user` 或任何 `pinned` 消息；绝不拆散
 *    `assistant` 与紧随其后的 `tool` 结果配对；跨计划→执行阶段完整携带摘要块。
 */
import type { CompactionMode } from '../../shared/protocol';
import { ChatMessage, ChatModel, contentToText } from './model';
import { parseToolCalls } from './toolcall';
import { redactSecrets } from './trajectoryStore';

/** 与既有上下文裁剪明示共用的幂等起始前缀（保持旧契约与测试兼容）。 */
export const CONTEXT_TRIM_NOTICE_PREFIX = '【上下文裁剪】';
/** 结构化摘要块的闭合标记（便于跨轮合并与 Plan→Execution 完整搬运）。 */
export const CONTEXT_COMPACTION_END_MARKER = '【/上下文裁剪】';

/** 无摘要条目或极紧预算时的兜底单行明示。 */
const MINIMAL_TRIM_NOTICE = `${CONTEXT_TRIM_NOTICE_PREFIX}更早的对话已按上下文预算移除；如需早前细节，请重新读取文件或让用户补充。`;

/** 合并入系统提示词的摘要块正文字符上限。 */
export const MAX_COMPACTION_SUMMARY_CHARS = 2_400;
/** `auto` 模式触发主动语义压缩的上下文水位比例（占当前预算）。 */
export const SEMANTIC_COMPACTION_WATERMARK = 0.8;
/** 主动语义压缩时至少保留的近期完整可裁单元数。 */
const KEEP_RECENT_UNITS = 2;
/** 语义压缩模型调用的默认超时（ms）。 */
const DEFAULT_SEMANTIC_TIMEOUT_MS = 10_000;

const MAX_INSPECTED_FILES = 12;
const MAX_FILE_CHANGES = 10;
const MAX_COMMANDS = 8;
const MAX_NOTES = 8;

/** 宽字符（CJK 等）按约 1 token/字估算，其余约 4 字符/token。 */
const CJK_RE =
  /[\u3040-\u30ff\u3100-\u312f\u31a0-\u31bf\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/g;

/** 单张图片的保守 token 估算常量（与 realAgent 共享同一口径）。 */
export const IMAGE_TOKEN_ESTIMATE = 2048;

export function estimateTokens(text: string): number {
  const cjk = (text.match(CJK_RE) || []).length;
  return Math.ceil(cjk + (text.length - cjk) / 4);
}

export function estimateMessageTokens(messages: readonly ChatMessage[]): number {
  let total = 0;
  for (const m of messages) {
    if (typeof m.content === 'string') {
      total += estimateTokens(m.content);
    } else {
      for (const p of m.content) {
        total += p.type === 'text' ? estimateTokens(p.text) : IMAGE_TOKEN_ESTIMATE;
      }
    }
    if (m.toolCalls) total += estimateTokens(JSON.stringify(m.toolCalls));
  }
  return total;
}

export interface CompactionSummary {
  inspectedFiles: string[];
  fileChanges: string[];
  commands: string[];
  notes: string[];
  rawText: string;
}

export interface CompactionOutcome {
  messages: ChatMessage[];
  compacted: boolean;
  mode: 'none' | 'deterministic' | 'semantic';
  fallback: boolean;
  evictedUnits: number;
  tokensBefore: number;
  tokensAfter: number;
  /** 若本次触发了语义摘要模型调用，上报其本地估算 Token 消耗以便记入会话总账。 */
  compactionUsage?: {
    prompt: number;
    completion: number;
    total: number;
    estimated: true;
  };
}

export interface CompactionOptions {
  mode: CompactionMode;
  maxTokens: number;
  /** 可选语义摘要模型（仅 `mode === 'auto'` 且非紧急降级时使用）。 */
  model?: ChatModel;
  /** 外部取消信号（与会话 abort 联动）。 */
  signal?: AbortSignal;
  /** 强制仅走确定性压缩（如 HTTP 413 紧急降级时禁用额外模型调用）。 */
  forceDeterministic?: boolean;
  /** 语义压缩超时覆盖（ms，测试可缩短）。 */
  semanticTimeoutMs?: number;
  /** 主动语义压缩水位比例（0.5–0.99，默认 0.8）。 */
  watermarkRatio?: number;
}

/** 可裁消息单元：一条 assistant + 紧随其后的零或多条 tool 结果消息。 */
interface MessageUnit {
  start: number;
  end: number; // exclusive
  pinned: boolean;
  messages: ChatMessage[];
}

function isStructuredHistory(messages: readonly ChatMessage[]): boolean {
  return (
    messages.length > 2 &&
    messages[0].role === 'system' &&
    messages[1].role === 'user' &&
    messages[2]?.role === 'assistant'
  );
}

function splitUnits(messages: readonly ChatMessage[]): MessageUnit[] {
  const units: MessageUnit[] = [];
  let i = 2;
  while (i < messages.length) {
    const start = i;
    let pinned = !!messages[start].pinned;
    let end = start + 1;
    while (end < messages.length && messages[end].role === 'tool') {
      if (messages[end].pinned) pinned = true;
      end++;
    }
    units.push({
      start,
      end,
      pinned,
      messages: messages.slice(start, end),
    });
    i = end;
  }
  return units;
}

/** 从 system 消息中剥离既有裁剪明示或摘要块，返回「基础 system 文本」与「已有摘要正文」。 */
export function extractExistingCompactionBlock(system: ChatMessage): {
  baseText: string;
  existingBlock?: string;
} {
  const full = contentToText(system.content);
  const lines = full.split('\n');
  const startIdx = lines.findIndex((l) => l.startsWith(CONTEXT_TRIM_NOTICE_PREFIX));
  if (startIdx < 0) return { baseText: full };

  const endIdx = lines.findIndex(
    (l, idx) => idx > startIdx && l.trim() === CONTEXT_COMPACTION_END_MARKER,
  );
  if (endIdx >= 0) {
    const blockLines = lines.slice(startIdx, endIdx + 1);
    const remaining = [...lines.slice(0, startIdx), ...lines.slice(endIdx + 1)];
    return {
      baseText: remaining
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trimEnd(),
      existingBlock: blockLines.join('\n'),
    };
  }

  // 兼容旧版单行裁剪明示
  const remaining = lines.filter((_, idx) => idx !== startIdx);
  return {
    baseText: remaining.join('\n').trimEnd(),
    existingBlock: lines[startIdx],
  };
}

/** 把 `from` 中的压缩摘要块或裁剪明示搬运到 `base` 上（用于计划→执行切换）。 */
export function carryCompactionSummary(base: ChatMessage, from: ChatMessage): ChatMessage {
  const { existingBlock } = extractExistingCompactionBlock(from);
  if (!existingBlock) return base;
  const { baseText } = extractExistingCompactionBlock(base);
  return {
    ...base,
    content: baseText ? `${baseText}\n${existingBlock}` : existingBlock,
  };
}

function pushBounded(target: string[], item: string, maxItems: number, maxLen = 140): void {
  const safe = redactSecrets(item).replace(/\s+/g, ' ').trim();
  if (!safe) return;
  const clipped = safe.length > maxLen ? safe.slice(0, maxLen - 1) + '…' : safe;
  if (target.includes(clipped)) return;
  if (target.length >= maxItems) {
    target.shift(); // 保留最新事实，淘汰最早一条
  }
  target.push(clipped);
}

/** 把已有摘要块重新解析回结构化槽位，便于多轮压缩（含语义→确定性）幂等合并而不丢事实。 */
function parseSummaryFromBlock(existingBlock?: string): Omit<CompactionSummary, 'rawText'> {
  const result = {
    inspectedFiles: [] as string[],
    fileChanges: [] as string[],
    commands: [] as string[],
    notes: [] as string[],
  };
  if (!existingBlock) return result;
  for (const rawLine of existingBlock.split('\n')) {
    const trimmed = rawLine.trim();
    if (
      !trimmed ||
      trimmed.startsWith(CONTEXT_TRIM_NOTICE_PREFIX) ||
      trimmed === CONTEXT_COMPACTION_END_MARKER ||
      trimmed === MINIMAL_TRIM_NOTICE
    ) {
      continue;
    }
    // 兼容模型语义摘要常见格式（`- ` / `* ` / `• `、Markdown 加粗 `**...**`、中英文冒号）
    const normalized = trimmed.replace(/^[-*•]\s+/, '').replace(/\*\*/g, '');
    const slotMatch = normalized.match(/^(已检查文件|文件改动|命令结果|关键进展)[：:]\s*(.*)$/);
    if (slotMatch) {
      const [, slotName, body] = slotMatch;
      const items = body.split(/[；;]/);
      if (slotName === '已检查文件') {
        for (const item of items) pushBounded(result.inspectedFiles, item, MAX_INSPECTED_FILES);
      } else if (slotName === '文件改动') {
        for (const item of items) pushBounded(result.fileChanges, item, MAX_FILE_CHANGES);
      } else if (slotName === '命令结果') {
        for (const item of items) pushBounded(result.commands, item, MAX_COMMANDS);
      } else {
        for (const item of items) pushBounded(result.notes, item, MAX_NOTES);
      }
    } else {
      // 兜底保留未命中固定槽位前缀的语义摘要条目，避免二次确定性压缩静默丢弃
      pushBounded(result.notes, normalized, MAX_NOTES);
    }
  }
  return result;
}

function summarizeToolResult(text: string): string {
  const safe = redactSecrets(text).replace(/\r\n/g, '\n').trim();
  if (!safe) return '空输出';
  const firstLine = safe
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean);
  if (!firstLine) return '空输出';
  return firstLine.length > 90 ? firstLine.slice(0, 89) + '…' : firstLine;
}

/** 从被移出的消息单元中确定性地提取四类工作事实。 */
export function extractStructuredFacts(
  evictedUnits: readonly MessageUnit[],
  existingBlock?: string,
): CompactionSummary {
  const slots = parseSummaryFromBlock(existingBlock);

  for (const unit of evictedUnits) {
    const assistantMsg = unit.messages[0];
    const toolMsgs = unit.messages.slice(1);
    const toolResultById = new Map<string, string>();
    for (const tm of toolMsgs) {
      if (tm.toolCallId) toolResultById.set(tm.toolCallId, contentToText(tm.content));
    }

    // 1. 提取工具调用及其配对结果（同时兼容原生 toolCalls 与文本 fenced toolcall）
    const calls =
      assistantMsg.toolCalls && assistantMsg.toolCalls.length > 0
        ? assistantMsg.toolCalls
        : parseToolCalls(contentToText(assistantMsg.content));
    for (let idx = 0; idx < calls.length; idx++) {
      const tc = calls[idx];
      const resultText =
        (tc.id ? toolResultById.get(tc.id) : undefined) ??
        (toolMsgs[idx] ? contentToText(toolMsgs[idx].content) : '');
      const args = tc.input ?? {};
      const targetPath = typeof args.path === 'string' ? args.path.trim() : '';

      if (
        tc.tool === 'read_file' ||
        tc.tool === 'grep' ||
        tc.tool === 'glob' ||
        tc.tool === 'list_dir' ||
        tc.tool === 'repo_map'
      ) {
        const range =
          typeof args.startLine === 'number' || typeof args.endLine === 'number'
            ? `:${args.startLine ?? 1}-${args.endLine ?? ''}`
            : '';
        const label =
          tc.tool === 'grep'
            ? `grep(${String(args.pattern ?? '').slice(0, 30)}${targetPath ? ` in ${targetPath}` : ''})`
            : tc.tool === 'glob'
              ? `glob(${String(args.pattern ?? '')})`
              : `${targetPath || '.'}${range}`;
        const failed = resultText.includes('失败：') || resultText.includes('错误');
        pushBounded(slots.inspectedFiles, failed ? `${label}（失败）` : label, MAX_INSPECTED_FILES);
      } else if (tc.tool === 'write_file' || tc.tool === 'apply_patch') {
        const outcome = resultText.includes('已拒绝')
          ? '已拒绝'
          : resultText.includes('已写入编辑器')
            ? '已写入编辑器'
            : resultText.includes('已应用') || resultText.includes('成功')
              ? '已应用'
              : resultText.includes('失败')
                ? `失败(${summarizeToolResult(resultText)})`
                : summarizeToolResult(resultText);
        pushBounded(slots.fileChanges, `${targetPath || tc.tool}: ${outcome}`, MAX_FILE_CHANGES);
      } else if (tc.tool === 'bash_execute') {
        const cmd = typeof args.command === 'string' ? args.command.trim().slice(0, 60) : 'bash';
        pushBounded(slots.commands, `${cmd} => ${summarizeToolResult(resultText)}`, MAX_COMMANDS);
      } else if (tc.tool === 'remember') {
        pushBounded(slots.notes, `记忆: ${summarizeToolResult(resultText)}`, MAX_NOTES);
      }
    }

    // 2. 提取非 toolcall 正文中的路径/结论摘要（兼容 fenced toolcall 模式）
    const assistantText = redactSecrets(contentToText(assistantMsg.content))
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (assistantText && assistantText.length >= 6) {
      pushBounded(slots.notes, assistantText, MAX_NOTES, 120);
    }

    // 若没有原生 toolCalls 但存在 tool 结果消息（fenced toolcall 回灌），也从结果中提取路径/命令线索
    if (calls.length === 0 && toolMsgs.length > 0) {
      for (const tm of toolMsgs) {
        const txt = contentToText(tm.content);
        if (/补丁|已应用|已拒绝|写入/.test(txt)) {
          pushBounded(slots.fileChanges, summarizeToolResult(txt), MAX_FILE_CHANGES);
        } else if (/exit|退出码|stdout|stderr|测试|PASS|FAIL/i.test(txt)) {
          pushBounded(slots.commands, summarizeToolResult(txt), MAX_COMMANDS);
        } else if (txt.trim()) {
          pushBounded(slots.notes, summarizeToolResult(txt), MAX_NOTES);
        }
      }
    }
  }

  const rawText = formatCompactionBlock(slots, MAX_COMPACTION_SUMMARY_CHARS);
  return { ...slots, rawText };
}

function formatCompactionBlock(
  slots: Omit<CompactionSummary, 'rawText'>,
  maxChars: number,
): string {
  const bodyLines: string[] = [];
  if (slots.inspectedFiles.length > 0) {
    bodyLines.push(`- 已检查文件：${slots.inspectedFiles.join('；')}`);
  }
  if (slots.fileChanges.length > 0) {
    bodyLines.push(`- 文件改动：${slots.fileChanges.join('；')}`);
  }
  if (slots.commands.length > 0) {
    bodyLines.push(`- 命令结果：${slots.commands.join('；')}`);
  }
  if (slots.notes.length > 0) {
    bodyLines.push(`- 关键进展：${slots.notes.join('；')}`);
  }
  if (bodyLines.length === 0) return MINIMAL_TRIM_NOTICE;

  const header = `${CONTEXT_TRIM_NOTICE_PREFIX}更早的对话已压缩为结构化工作摘要（如需原始细节请重读文件）：`;
  let body = redactSecrets(bodyLines.join('\n'));
  const budgetForBody = Math.max(
    0,
    maxChars - header.length - CONTEXT_COMPACTION_END_MARKER.length - 4,
  );
  if (budgetForBody < 40) return MINIMAL_TRIM_NOTICE;
  if (body.length > budgetForBody) {
    body = body.slice(0, budgetForBody - 1).trimEnd() + '…';
  }
  return [header, body, CONTEXT_COMPACTION_END_MARKER].join('\n');
}

function attachCompactionBlock(system: ChatMessage, block: string): ChatMessage {
  const { baseText } = extractExistingCompactionBlock(system);
  const safeBlock = redactSecrets(block);
  return {
    ...system,
    content: baseText ? `${baseText}\n${safeBlock}` : safeBlock,
  };
}

function rebuildMessages(
  system: ChatMessage,
  initialUser: ChatMessage,
  keptUnits: readonly MessageUnit[],
): ChatMessage[] {
  const out: ChatMessage[] = [system, initialUser];
  for (const u of keptUnits) out.push(...u.messages);
  return out;
}

/**
 * 确定性本地上下文压缩器：零外部调用、永不失败。
 *
 * 行为：
 *  - 未超预算或无可压缩单元时原样返回原数组引用（零拷贝）；
 *  - 按从旧到新顺序整轮移出非 `pinned` 单元直到满足 `maxTokens`；
 *  - 把移出单元提炼为结构化工作摘要合入 `messages[0]`；若摘要本身导致超预算，则优先
 *    再移出旧单元，或在极端紧预算下收窄摘要直至回落到 `MINIMAL_TRIM_NOTICE`。
 */
export function compactMessagesDeterministic(
  messages: ChatMessage[],
  maxTokens: number,
): CompactionOutcome {
  const tokensBefore = estimateMessageTokens(messages);
  if (tokensBefore <= maxTokens || !isStructuredHistory(messages)) {
    return {
      messages,
      compacted: false,
      mode: 'none',
      fallback: false,
      evictedUnits: 0,
      tokensBefore,
      tokensAfter: tokensBefore,
    };
  }

  const units = splitUnits(messages);
  const kept = units.slice();
  const evicted: MessageUnit[] = [];
  const { existingBlock } = extractExistingCompactionBlock(messages[0]);

  const evictOneOldest = (): boolean => {
    const idx = kept.findIndex((u) => !u.pinned);
    if (idx < 0) return false;
    evicted.push(kept[idx]);
    kept.splice(idx, 1);
    return true;
  };

  while (
    kept.length > 0 &&
    estimateMessageTokens(rebuildMessages(messages[0], messages[1], kept)) > maxTokens
  ) {
    if (!evictOneOldest()) break;
  }

  if (evicted.length === 0) {
    return {
      messages,
      compacted: false,
      mode: 'none',
      fallback: false,
      evictedUnits: 0,
      tokensBefore,
      tokensAfter: tokensBefore,
    };
  }

  // 合入摘要并校验摘要自身占用：超预算时先继续移出非 pinned 旧单元，再按需缩短摘要
  let summary = extractStructuredFacts(evicted, existingBlock);
  let nextSystem = attachCompactionBlock(messages[0], summary.rawText);
  let candidate = rebuildMessages(nextSystem, messages[1], kept);

  while (estimateMessageTokens(candidate) > maxTokens && evictOneOldest()) {
    summary = extractStructuredFacts(evicted, existingBlock);
    nextSystem = attachCompactionBlock(messages[0], summary.rawText);
    candidate = rebuildMessages(nextSystem, messages[1], kept);
  }

  // 若已无更多非 pinned 单元可移出但摘要块仍超预算，逐步收窄摘要长度直到退回单行明示
  if (estimateMessageTokens(candidate) > maxTokens) {
    for (const cap of [1200, 600, 260, 0]) {
      const shrunk = cap > 0 ? formatCompactionBlock(summary, cap) : MINIMAL_TRIM_NOTICE;
      nextSystem = attachCompactionBlock(messages[0], shrunk);
      candidate = rebuildMessages(nextSystem, messages[1], kept);
      if (estimateMessageTokens(candidate) <= maxTokens) break;
    }
  }

  const tokensAfter = estimateMessageTokens(candidate);
  return {
    messages: candidate,
    compacted: true,
    mode: 'deterministic',
    fallback: false,
    evictedUnits: evicted.length,
    tokensBefore,
    tokensAfter,
  };
}

/** 语义压缩系统提示词（单次、无工具、受控输出长度）。 */
const SEMANTIC_COMPACTION_SYSTEM_PROMPT = [
  '你是对话上下文压缩助手。请把即将移出窗口的历史工程对话整理为紧凑、准确的中文工作摘要，严格保留以下四类信息（无则省略该项）：',
  '- 已检查文件：涉及的文件路径与关键发现',
  '- 文件改动：已应用、已拒绝或失败的修改',
  '- 命令结果：运行过的命令与关键成败/报错特征',
  '- 关键进展：已确认的结论与待办下一步',
  '要求：纯要点列表、不要编造未出现的事实、不要包含任何密钥或 Token、总长度不超过 800 字。',
].join('\n');

function buildSemanticDigestInput(
  evictedUnits: readonly MessageUnit[],
  existingBlock?: string,
): string {
  const parts: string[] = [];
  if (existingBlock) {
    parts.push('【此前已压缩的摘要】\n' + redactSecrets(existingBlock));
  }
  parts.push('【本次待压缩的较早轮次】');
  for (let i = 0; i < evictedUnits.length; i++) {
    const unit = evictedUnits[i];
    const lines: string[] = [`# 轮次 ${i + 1}`];
    for (const m of unit.messages) {
      const txt = redactSecrets(contentToText(m.content)).trim();
      const clipped = txt.length > 600 ? txt.slice(0, 599) + '…' : txt;
      if (m.toolCalls?.length) {
        const callDesc = m.toolCalls
          .map((c) => `${c.tool}(${redactSecrets(JSON.stringify(c.input ?? {})).slice(0, 120)})`)
          .join(', ');
        lines.push(`assistant.toolCalls: ${callDesc}`);
      }
      if (clipped) lines.push(`${m.role}: ${clipped}`);
    }
    parts.push(lines.join('\n'));
  }
  const combined = parts.join('\n\n');
  // 给摘要器本身的输入也设硬上限，防止压缩请求本身撞 413
  return combined.length > 12_000 ? combined.slice(0, 11_999) + '…' : combined;
}

/**
 * 统一上下文预算与自动压缩入口（供 `realAgent.sendModelRequest` 调用）。
 *
 *  - `mode === 'off'`：不执行结构化摘要，仅做最轻量的旧轮次移除（与历史行为一致）；
 *  - `mode === 'deterministic'` 或 `forceDeterministic === true`：直接运行确定性结构化压缩；
 *  - `mode === 'auto'`：在估算 Token 达到高水位（默认 80%）且存在足够旧轮次时，尝试语义压缩，
 *    任何超时、失败、取消或空返回均自动回退到本地确定性压缩。
 */
export async function compactMessagesWithBudget(
  messages: ChatMessage[],
  opts: CompactionOptions,
): Promise<CompactionOutcome> {
  const tokensBefore = estimateMessageTokens(messages);
  if (!isStructuredHistory(messages)) {
    return {
      messages,
      compacted: false,
      mode: 'none',
      fallback: false,
      evictedUnits: 0,
      tokensBefore,
      tokensAfter: tokensBefore,
    };
  }

  // `off` 模式：仅当严格超预算时退回基础单行裁剪（零摘要开销）
  if (opts.mode === 'off') {
    if (tokensBefore <= opts.maxTokens) {
      return {
        messages,
        compacted: false,
        mode: 'none',
        fallback: false,
        evictedUnits: 0,
        tokensBefore,
        tokensAfter: tokensBefore,
      };
    }
    const units = splitUnits(messages);
    const kept = units.slice();
    let evictedCount = 0;
    while (
      kept.length > 0 &&
      estimateMessageTokens(rebuildMessages(messages[0], messages[1], kept)) > opts.maxTokens
    ) {
      const idx = kept.findIndex((u) => !u.pinned);
      if (idx < 0) break;
      kept.splice(idx, 1);
      evictedCount++;
    }
    if (evictedCount === 0) {
      return {
        messages,
        compacted: false,
        mode: 'none',
        fallback: false,
        evictedUnits: 0,
        tokensBefore,
        tokensAfter: tokensBefore,
      };
    }
    const nextSystem = attachCompactionBlock(messages[0], MINIMAL_TRIM_NOTICE);
    let candidate = rebuildMessages(nextSystem, messages[1], kept);
    while (estimateMessageTokens(candidate) > opts.maxTokens) {
      const idx = kept.findIndex((u) => !u.pinned);
      if (idx < 0) break;
      kept.splice(idx, 1);
      evictedCount++;
      candidate = rebuildMessages(nextSystem, messages[1], kept);
    }
    const tokensAfter = estimateMessageTokens(candidate);
    return {
      messages: candidate,
      compacted: true,
      mode: 'deterministic',
      fallback: false,
      evictedUnits: evictedCount,
      tokensBefore,
      tokensAfter,
    };
  }

  // 确定性模式或 413 紧急降级：纯本地零延迟执行
  if (opts.mode === 'deterministic' || opts.forceDeterministic || !opts.model) {
    return compactMessagesDeterministic(messages, opts.maxTokens);
  }

  // auto 模式：先看是否达到高水位（或已超预算）
  const ratio = Math.max(0.5, Math.min(0.99, opts.watermarkRatio ?? SEMANTIC_COMPACTION_WATERMARK));
  const watermark = Math.floor(opts.maxTokens * ratio);
  if (tokensBefore < watermark) {
    return {
      messages,
      compacted: false,
      mode: 'none',
      fallback: false,
      evictedUnits: 0,
      tokensBefore,
      tokensAfter: tokensBefore,
    };
  }

  const units = splitUnits(messages);
  const unpinnedIndices = units.map((u, idx) => (u.pinned ? -1 : idx)).filter((idx) => idx >= 0);

  // 未超预算但触及高水位：若旧轮次太少（不足以保留最近 2 轮后再压出至少 1 轮），暂不发摘要请求
  if (unpinnedIndices.length <= KEEP_RECENT_UNITS) {
    return compactMessagesDeterministic(messages, opts.maxTokens);
  }

  // 决定待压缩的较旧非 pinned 单元：保留最近 KEEP_RECENT_UNITS 个非 pinned 单元
  const evictCount = unpinnedIndices.length - KEEP_RECENT_UNITS;
  const evictSet = new Set(unpinnedIndices.slice(0, evictCount));
  const evictedUnits = units.filter((_, idx) => evictSet.has(idx));
  const keptUnits = units.filter((_, idx) => !evictSet.has(idx));

  const { existingBlock } = extractExistingCompactionBlock(messages[0]);
  const digestInput = buildSemanticDigestInput(evictedUnits, existingBlock);

  const timeoutMs = Math.max(50, Math.floor(opts.semanticTimeoutMs ?? DEFAULT_SEMANTIC_TIMEOUT_MS));
  const localAbort = new AbortController();
  const onParentAbort = () => localAbort.abort();
  if (opts.signal?.aborted) {
    return {
      ...compactMessagesDeterministic(messages, opts.maxTokens),
      fallback: true,
    };
  }
  opts.signal?.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => localAbort.abort(), timeoutMs);

  const semanticRequestMessages: ChatMessage[] = [
    { role: 'system', content: SEMANTIC_COMPACTION_SYSTEM_PROMPT },
    { role: 'user', content: digestInput },
  ];
  let semanticText: string;
  let compactionUsage: CompactionOutcome['compactionUsage'];
  try {
    const res = await opts.model.chat(semanticRequestMessages, {
      signal: localAbort.signal,
      idleTimeoutMs: 0,
      maxRetries: 0,
      maxTokens: 800,
      temperature: 0.1,
    });
    const promptTok = estimateMessageTokens(semanticRequestMessages);
    const completionTok = estimateTokens(res.content ?? '') + estimateTokens(res.reasoning ?? '');
    compactionUsage = {
      prompt: promptTok,
      completion: completionTok,
      total: promptTok + completionTok,
      estimated: true,
    };
    semanticText = redactSecrets((res.content ?? '').trim());
  } catch {
    semanticText = '';
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onParentAbort);
  }

  if (!semanticText) {
    // 语义摘要失败 / 超时 / 空返回 -> 回退确定性压缩
    const det = compactMessagesDeterministic(messages, opts.maxTokens);
    if (det.compacted) {
      return { ...det, fallback: true, compactionUsage };
    }
    // 处于高水位但未超硬预算时，仍以确定性方式压出刚才选定的旧轮次，确保释放水位
    const summary = extractStructuredFacts(evictedUnits, existingBlock);
    const nextSystem = attachCompactionBlock(messages[0], summary.rawText);
    const candidate = rebuildMessages(nextSystem, messages[1], keptUnits);
    const tokensAfter = estimateMessageTokens(candidate);
    if (tokensAfter < tokensBefore) {
      return {
        messages: candidate,
        compacted: true,
        mode: 'deterministic',
        fallback: true,
        evictedUnits: evictedUnits.length,
        tokensBefore,
        tokensAfter,
        compactionUsage,
      };
    }
    return {
      messages,
      compacted: false,
      mode: 'none',
      fallback: true,
      evictedUnits: 0,
      tokensBefore,
      tokensAfter: tokensBefore,
      compactionUsage,
    };
  }

  const header = `${CONTEXT_TRIM_NOTICE_PREFIX}更早的对话已由模型压缩为工作摘要（如需原始细节请重读文件）：`;
  const maxBody = Math.max(
    120,
    MAX_COMPACTION_SUMMARY_CHARS - header.length - CONTEXT_COMPACTION_END_MARKER.length - 4,
  );
  const clippedBody =
    semanticText.length > maxBody
      ? semanticText.slice(0, maxBody - 1).trimEnd() + '…'
      : semanticText;
  const block = [header, clippedBody, CONTEXT_COMPACTION_END_MARKER].join('\n');

  const nextSystem = attachCompactionBlock(messages[0], block);
  const candidate = rebuildMessages(nextSystem, messages[1], keptUnits);
  const candidateTokens = estimateMessageTokens(candidate);

  // 若语义压缩后仍高于硬预算，再交给确定性压缩器继续安全收口
  if (candidateTokens > opts.maxTokens) {
    const fin = compactMessagesDeterministic(candidate, opts.maxTokens);
    return {
      messages: fin.messages,
      compacted: true,
      mode: 'semantic',
      fallback: false,
      evictedUnits: evictedUnits.length + fin.evictedUnits,
      tokensBefore,
      tokensAfter: fin.tokensAfter,
      compactionUsage,
    };
  }

  // 防反向膨胀：高水位主动压缩时若模型返回的摘要反而比被移出轮次更长，尝试确定性摘要或放弃压缩
  if (tokensBefore <= opts.maxTokens && candidateTokens >= tokensBefore) {
    const detSummary = extractStructuredFacts(evictedUnits, existingBlock);
    const detCandidate = rebuildMessages(
      attachCompactionBlock(messages[0], detSummary.rawText),
      messages[1],
      keptUnits,
    );
    const detTokens = estimateMessageTokens(detCandidate);
    if (detTokens < tokensBefore) {
      return {
        messages: detCandidate,
        compacted: true,
        mode: 'deterministic',
        fallback: true,
        evictedUnits: evictedUnits.length,
        tokensBefore,
        tokensAfter: detTokens,
        compactionUsage,
      };
    }
    return {
      messages,
      compacted: false,
      mode: 'none',
      fallback: true,
      evictedUnits: 0,
      tokensBefore,
      tokensAfter: tokensBefore,
      compactionUsage,
    };
  }

  return {
    messages: candidate,
    compacted: true,
    mode: 'semantic',
    fallback: false,
    evictedUnits: evictedUnits.length,
    tokensBefore,
    tokensAfter: candidateTokens,
    compactionUsage,
  };
}

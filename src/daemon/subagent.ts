/**
 * 只读调研子代理（Spec 006 / Read-Only Subagent）。
 *
 * 为主 Agent 提供 depth=1 的独立只读代码检索循环：
 *  - 工具清单硬性限定为 `read_file` / `list_dir` / `grep` / `glob` / `repo_map`；
 *  - 严禁包含任何写盘、命令执行或递归子代理工具；
 *  - 若模型尝试调用白名单之外的工具，采用 fail-closed 拒绝并返回错误文本给模型，绝不执行；
 *  - 支持原生 tool_calls 与 fenced 文本工具调用兜底（parseToolCalls）；
 *  - 支持 AbortSignal 随时中止、轮次耗尽无工具收束调用、以及输出摘要安全截断。
 */

import { ChatMessage, ChatModel, ToolDefinition } from './model';
import { READONLY_TOOL_NAMES } from './planMode';
import { RepoMapIndex } from './repoMap';
import { parseToolCalls } from './toolcall';
import {
  FileRangeResult,
  globFiles,
  GrepResult,
  grepFiles,
  listDirectory,
  readFileRange,
  readTextFile,
} from './tools';

export const DEFAULT_SUBAGENT_MAX_ROUNDS = 6;
export const MIN_SUBAGENT_MAX_ROUNDS = 1;
export const MAX_SUBAGENT_MAX_ROUNDS = 10;
export const DEFAULT_SUBAGENT_MAX_SUMMARY_CHARS = 4_000;
const MAX_SUBAGENT_TOOL_CALLS_PER_ROUND = 8;
const MAX_SUBAGENT_TOOL_OUTPUT_CHARS = 12_000;
const MAX_SUBAGENT_READ_BYTES = 64 * 1024;

const ALLOWED_TOOL_SET: ReadonlySet<string> = new Set(READONLY_TOOL_NAMES);

/**
 * 子代理专用只读工具定义（硬性 depth=1 只读隔离，绝不含写盘、命令执行或递归子代理工具）。
 */
export const SUBAGENT_READONLY_TOOLS: ToolDefinition[] = [
  {
    name: 'read_file',
    description: '读取工作区内的文本文件（可用 startLine/endLine 精读片段，缺省读全文）',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: '文件路径：工作区内绝对路径，或相对工作区的路径（如 src/daemon/tools.ts）',
        },
        startLine: {
          type: 'number',
          description: '起始行（1-based，可选；配合 endLine 精读片段）',
        },
        endLine: { type: 'number', description: '结束行（1-based 含，可选）' },
      },
      required: ['path'],
    },
  },
  {
    name: 'list_dir',
    description: '列出工作区目录内容（只读）',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: '目录路径：相对工作区或绝对路径；缺省为工作区根',
        },
      },
    },
  },
  {
    name: 'grep',
    description:
      '跨文件搜索匹配的行（只读，跳过 node_modules/.git 与二进制、超大文件）。pattern 按正则解析。',
    parameters: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description: '正则表达式（如 "resolveTarget|assertPathInside"）',
        },
        path: { type: 'string', description: '搜索目录：相对工作区或绝对路径；缺省为工作区根' },
        include: { type: 'string', description: '文件名过滤通配（如 *.ts，可选）' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'glob',
    description: '按文件名通配符定位文件（只读，跳过 node_modules/.git）',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '文件名通配（如 *.ts、test*）' },
        path: { type: 'string', description: '搜索目录：相对工作区或绝对路径；缺省为工作区根' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'repo_map',
    description: '查看工作区或指定子目录的轻量代码结构与顶层符号地图（只读）',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: '子目录或文件路径：相对工作区或绝对路径；缺省为整个工作区',
        },
        maxChars: { type: 'number', description: '可选字符上限（400–16000，缺省 4000）' },
      },
    },
  },
];

export interface SubagentRunOptions {
  task: string;
  focusPath?: string;
  maxRounds?: number;
  model: ChatModel;
  workspaceRoot: string;
  workspaceRoots?: string[];
  allowedDirs?: string[];
  repoMapIndex?: RepoMapIndex;
  signal?: AbortSignal;
  maxSummaryChars?: number;
  onToolCall?: (tool: string, input: Record<string, unknown>) => void;
}

export interface SubagentRunResult {
  ok: boolean;
  summary: string;
  rounds: number;
  toolCalls: number;
  durationMs: number;
  canceled?: boolean;
  error?: string;
}

const SUBAGENT_SYSTEM_PROMPT = [
  '你是只读代码调研子代理（Read-Only Subagent），负责高效检索代码库并向主代理返回结构化事实摘要。',
  '',
  '约束与纪律：',
  '1. 你只能使用只读工具：read_file、list_dir、grep、glob、repo_map；严禁尝试修改文件、执行命令或调用其他未提供工具。',
  '2. 先用 repo_map / glob / grep 快速缩小范围，再用 read_file(startLine/endLine) 精读关键代码，尽量用最少轮次拿到确凿证据。',
  '3. 所有结论必须以实际读取到的代码为准，明确列出涉及的文件路径、关键符号名与行号范围。',
  '4. 调研完成后直接输出紧凑清晰的中文摘要，不再发起工具调用。',
].join('\n');

const SUBAGENT_COLLAPSE_INSTRUCTION =
  '（系统提示）调研轮次已达上限，不能再调用任何工具。请立即基于上面已经读取到的代码与搜索结果，' +
  '直接输出最终调研摘要（包含关键文件路径、符号与结论；未覆盖部分如实说明），不要输出任何工具调用。';

function clampRounds(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_SUBAGENT_MAX_ROUNDS;
  return Math.max(MIN_SUBAGENT_MAX_ROUNDS, Math.min(MAX_SUBAGENT_MAX_ROUNDS, Math.floor(raw)));
}

function clampSummaryChars(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_SUBAGENT_MAX_SUMMARY_CHARS;
  return Math.max(1, Math.floor(raw));
}

function clipText(text: string, maxChars: number, suffix = '\n…（已截断）'): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= suffix.length) return text.slice(0, maxChars);
  return text.slice(0, maxChars - suffix.length) + suffix;
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return err instanceof Error && err.name === 'AbortError';
}

function formatGrepResult(res: GrepResult): string {
  if (res.matches.length === 0) {
    return res.walkExhausted
      ? '(搜索未完成：目录遍历超出预算，无法断言无匹配，请缩小 path 或 pattern 范围)'
      : '(无匹配)';
  }
  const body = res.matches.map((m) => `${m.file}:${m.line}: ${m.text}`).join('\n');
  return res.truncated ? `${body}\n…（结果过多已截断）` : body;
}

function formatFileRange(filePath: string, range: FileRangeResult): string {
  return `[${filePath} L${range.startLine}-L${range.endLine} / 共 ${range.totalLines} 行]\n${range.content}`;
}

async function executeReadOnlyTool(
  tool: string,
  input: Record<string, unknown>,
  opts: SubagentRunOptions,
): Promise<string> {
  if (!ALLOWED_TOOL_SET.has(tool)) {
    return `错误：只读子代理禁止调用非只读工具 "${tool}"（仅允许 ${READONLY_TOOL_NAMES.join(', ')}）。请改用只读工具或直接输出摘要。`;
  }

  const roots = opts.workspaceRoots?.length ? opts.workspaceRoots : opts.workspaceRoot;
  const allowedDirs = opts.allowedDirs ?? [];

  try {
    let output: string;
    if (tool === 'list_dir') {
      const { names } = listDirectory(roots, allowedDirs, String(input.path ?? ''));
      output = names.length > 0 ? names.join('\n') : '(空目录)';
    } else if (tool === 'grep') {
      const res = await grepFiles(roots, allowedDirs, String(input.pattern ?? ''), {
        dir: String(input.path ?? ''),
        include: input.include ? String(input.include) : undefined,
      });
      output = formatGrepResult(res);
    } else if (tool === 'glob') {
      const res = await globFiles(roots, allowedDirs, String(input.pattern ?? ''), {
        dir: String(input.path ?? ''),
      });
      output = res.files.length
        ? res.files.join('\n') + (res.truncated ? '\n…（结果过多已截断）' : '')
        : res.walkExhausted
          ? '(搜索未完成：目录遍历超出预算，无法断言无匹配文件，请缩小 path 或通配范围)'
          : '(无匹配文件)';
    } else if (tool === 'repo_map') {
      const subpath =
        typeof input.path === 'string' && input.path.trim() ? input.path.trim() : undefined;
      const maxChars = typeof input.maxChars === 'number' ? input.maxChars : undefined;
      const rootList = Array.isArray(roots) ? roots : [roots];
      const index = opts.repoMapIndex ?? new RepoMapIndex(rootList);
      const snap = await index.build({ subpath, maxChars, allowedDirs });
      output = snap?.section ?? '(该路径下未找到可索引的源码文件)';
    } else if (tool === 'read_file') {
      const target = String(input.path ?? '');
      const startLine = typeof input.startLine === 'number' ? input.startLine : undefined;
      const endLine = typeof input.endLine === 'number' ? input.endLine : undefined;
      if (startLine !== undefined || endLine !== undefined) {
        const range = readFileRange(roots, allowedDirs, target, { startLine, endLine });
        output = formatFileRange(target, range);
      } else {
        const read = readTextFile(roots, allowedDirs, target, MAX_SUBAGENT_READ_BYTES);
        output = read.truncated ? `${read.content}\n…（文件过大已截断）` : read.content;
      }
    } else {
      return `错误：不支持的工具 "${tool}"`;
    }
    return clipText(output, MAX_SUBAGENT_TOOL_OUTPUT_CHARS);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return `${tool} 失败：${msg}`;
  }
}

/**
 * 运行一次独立的 depth=1 只读调研子代理。
 */
export async function runReadOnlySubagent(opts: SubagentRunOptions): Promise<SubagentRunResult> {
  const startedAt = Date.now();
  const maxRounds = clampRounds(opts.maxRounds);
  const maxSummaryChars = clampSummaryChars(opts.maxSummaryChars);

  const task = typeof opts.task === 'string' ? opts.task.trim() : '';
  if (!task) {
    return {
      ok: false,
      summary: '',
      rounds: 0,
      toolCalls: 0,
      durationMs: Date.now() - startedAt,
      error: '子代理任务描述不能为空',
    };
  }

  if (opts.signal?.aborted) {
    return {
      ok: false,
      summary: '',
      rounds: 0,
      toolCalls: 0,
      durationMs: Date.now() - startedAt,
      canceled: true,
      error: '子代理已取消',
    };
  }

  const userLines = [`调研任务：${task}`];
  if (opts.focusPath?.trim()) {
    userLines.push(`优先关注路径：${opts.focusPath.trim()}`);
  }
  userLines.push(`轮次预算：最多 ${maxRounds} 轮工具调用，请及时收敛并给出明确结论。`);

  const messages: ChatMessage[] = [
    { role: 'system', content: SUBAGENT_SYSTEM_PROMPT },
    { role: 'user', content: userLines.join('\n') },
  ];

  let rounds = 0;
  let toolCalls = 0;
  let lastContent = '';

  for (let round = 1; round <= maxRounds; round++) {
    if (opts.signal?.aborted) {
      return {
        ok: false,
        summary: clipText(lastContent.trim(), maxSummaryChars),
        rounds,
        toolCalls,
        durationMs: Date.now() - startedAt,
        canceled: true,
        error: '子代理已取消',
      };
    }

    let completion;
    try {
      completion = await opts.model.chat(messages, {
        tools: SUBAGENT_READONLY_TOOLS,
        signal: opts.signal,
      });
    } catch (err) {
      if (isAbortError(err, opts.signal)) {
        return {
          ok: false,
          summary: clipText(lastContent.trim(), maxSummaryChars),
          rounds,
          toolCalls,
          durationMs: Date.now() - startedAt,
          canceled: true,
          error: '子代理已取消',
        };
      }
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        summary: clipText(lastContent.trim(), maxSummaryChars),
        rounds,
        toolCalls,
        durationMs: Date.now() - startedAt,
        error: `子代理模型调用失败：${msg}`,
      };
    }

    rounds++;
    const content = completion.content ?? '';
    if (content.trim()) lastContent = content;

    const nativeCalls =
      completion.toolCalls && completion.toolCalls.length > 0 ? completion.toolCalls : undefined;
    const calls = nativeCalls ?? parseToolCalls(content);

    if (calls.length === 0) {
      return {
        ok: true,
        summary: clipText(content.trim(), maxSummaryChars),
        rounds,
        toolCalls,
        durationMs: Date.now() - startedAt,
      };
    }

    messages.push({ role: 'assistant', content, toolCalls: nativeCalls });

    const executedCalls = calls.slice(0, MAX_SUBAGENT_TOOL_CALLS_PER_ROUND);
    for (const call of executedCalls) {
      if (opts.signal?.aborted) {
        return {
          ok: false,
          summary: clipText(lastContent.trim(), maxSummaryChars),
          rounds,
          toolCalls,
          durationMs: Date.now() - startedAt,
          canceled: true,
          error: '子代理已取消',
        };
      }
      toolCalls++;
      opts.onToolCall?.(call.tool, call.input);
      const output = await executeReadOnlyTool(call.tool, call.input, opts);
      messages.push({
        role: 'tool',
        content: `tool=${call.tool}\n${output}`,
        toolCallId: call.id,
      });
    }

    if (calls.length > executedCalls.length) {
      for (const skipped of calls.slice(executedCalls.length)) {
        messages.push({
          role: 'tool',
          // 模板串拆成两段：单行过长会触发代码规范 120 列限制
          content:
            `tool=${skipped.tool}\n未执行：单轮工具调用数（${calls.length}）` +
            `超过上限（${MAX_SUBAGENT_TOOL_CALLS_PER_ROUND}），请下一轮按需精简调用。`,
          toolCallId: skipped.id,
        });
      }
    }
  }

  // 轮次耗尽：做一次不带 tools 的收束调用，让模型基于已有信息汇总结论
  if (opts.signal?.aborted) {
    return {
      ok: false,
      summary: clipText(lastContent.trim(), maxSummaryChars),
      rounds,
      toolCalls,
      durationMs: Date.now() - startedAt,
      canceled: true,
      error: '子代理已取消',
    };
  }

  messages.push({ role: 'user', content: SUBAGENT_COLLAPSE_INSTRUCTION });
  try {
    const finalRes = await opts.model.chat(messages, {
      signal: opts.signal,
    });
    const finalText = (finalRes.content ?? '').trim() || lastContent.trim();
    return {
      ok: true,
      summary: clipText(finalText, maxSummaryChars),
      rounds,
      toolCalls,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    if (isAbortError(err, opts.signal)) {
      return {
        ok: false,
        summary: clipText(lastContent.trim(), maxSummaryChars),
        rounds,
        toolCalls,
        durationMs: Date.now() - startedAt,
        canceled: true,
        error: '子代理已取消',
      };
    }
    if (lastContent.trim()) {
      return {
        ok: true,
        summary: clipText(lastContent.trim(), maxSummaryChars),
        rounds,
        toolCalls,
        durationMs: Date.now() - startedAt,
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      summary: '',
      rounds,
      toolCalls,
      durationMs: Date.now() - startedAt,
      error: `子代理收束调用失败：${msg}`,
    };
  }
}

/**
 * 报错行 Quick Fix（Code Action）纯逻辑：筛选可修复诊断、组装精准提示词。
 *
 * 零 vscode 依赖，可独立单测；VSCode 适配层在 `src/quickFixProvider.ts`。
 */

export interface QuickFixDiagnostic {
  severity: 'error' | 'warning' | 'info' | 'hint';
  message: string;
  source?: string;
  code?: string | number;
  startLine: number;
  endLine: number;
}

export interface QuickFixPromptInput {
  relativePath: string;
  languageId: string;
  diagnostics: readonly QuickFixDiagnostic[];
  snippet: string;
  snippetStartLine: number;
}

/** 只对 Error / Warning 提供「用 CodeHelm 修复」入口，避免对纯提示/信息产生噪音。 */
export function filterFixableDiagnostics(
  diagnostics: readonly QuickFixDiagnostic[],
): QuickFixDiagnostic[] {
  return diagnostics.filter((d) => d.severity === 'error' || d.severity === 'warning');
}

export function quickFixTitle(count: number): string {
  return count > 1 ? `用 CodeHelm 修复此处的 ${count} 个问题` : '用 CodeHelm 修复此问题';
}

export function buildQuickFixPrompt(input: QuickFixPromptInput): string {
  const diags = input.diagnostics.slice(0, 10);
  const diagLines = diags.map((d, idx) => {
    const tag = d.severity === 'error' ? '错误' : '警告';
    const meta = [d.source, d.code !== undefined ? String(d.code) : ''].filter(Boolean).join(' ');
    const lineInfo = d.startLine === d.endLine ? `L${d.startLine}` : `L${d.startLine}-${d.endLine}`;
    return `${idx + 1}. [${tag}] ${lineInfo}${meta ? ` (${meta})` : ''}: ${d.message}`;
  });

  const parts = [
    `请帮我定位并修复 \`${input.relativePath}\` 中的以下诊断问题，说明原因并给出最小化修改：`,
    '',
    ...diagLines,
  ];

  const snippet = input.snippet.trimEnd();
  if (snippet) {
    const lang = input.languageId || '';
    parts.push(
      '',
      `相关代码（自第 ${input.snippetStartLine} 行起）：`,
      '```' + lang,
      snippet,
      '```',
    );
  }
  return parts.join('\n');
}

/** 终端选中报错/输出的排查提示词上限（保留末尾堆栈，报错结论通常在最底部）。 */
const MAX_TERMINAL_OUTPUT_CHARS = 8_000;

export function buildTerminalTroubleshootPrompt(selection: string): string {
  const cleaned = (selection ?? '').trim();
  if (!cleaned) return '';
  const body =
    cleaned.length > MAX_TERMINAL_OUTPUT_CHARS
      ? '…（前文过长已省略）\n' + cleaned.slice(-MAX_TERMINAL_OUTPUT_CHARS)
      : cleaned;
  return [
    '请帮我分析以下终端报错 / 输出，定位根因并给出修复方案：',
    '',
    '```text',
    body,
    '```',
  ].join('\n');
}

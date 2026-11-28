/**
 * 编辑器报错行 Quick Fix 提供器（CodeActionProvider）。
 *
 * 光标停在任意编译 / Lint 报错或警告上，按 Ctrl+. / 点灯泡即可一键唤起 dsh 定位修复。
 */
import * as vscode from 'vscode';
import {
  QuickFixDiagnostic,
  buildQuickFixPrompt,
  filterFixableDiagnostics,
  quickFixTitle,
} from './quickFix';

export const FIX_DIAGNOSTIC_COMMAND = 'codehelm.fixDiagnostic';

function toQuickFixDiagnostic(d: vscode.Diagnostic): QuickFixDiagnostic {
  const severity =
    d.severity === vscode.DiagnosticSeverity.Error
      ? 'error'
      : d.severity === vscode.DiagnosticSeverity.Warning
        ? 'warning'
        : d.severity === vscode.DiagnosticSeverity.Information
          ? 'info'
          : 'hint';
  const code =
    typeof d.code === 'string' || typeof d.code === 'number'
      ? d.code
      : d.code && typeof d.code === 'object'
        ? d.code.value
        : undefined;
  return {
    severity,
    message: d.message,
    source: typeof d.source === 'string' ? d.source : undefined,
    code,
    startLine: d.range.start.line + 1,
    endLine: d.range.end.line + 1,
  };
}

export class CodeHelmQuickFixProvider implements vscode.CodeActionProvider {
  static readonly providedCodeActionKinds = [vscode.CodeActionKind.QuickFix];

  provideCodeActions(
    document: vscode.TextDocument,
    range: vscode.Range | vscode.Selection,
    context: vscode.CodeActionContext,
  ): vscode.CodeAction[] {
    if (!context.diagnostics || context.diagnostics.length === 0) return [];
    const mapped = context.diagnostics.map((d) => ({ raw: d, norm: toQuickFixDiagnostic(d) }));
    const fixable = mapped.filter((x) => filterFixableDiagnostics([x.norm]).length > 0);
    if (fixable.length === 0) return [];

    const title = quickFixTitle(fixable.length);
    const action = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);
    action.diagnostics = fixable.map((x) => x.raw);
    action.command = {
      command: FIX_DIAGNOSTIC_COMMAND,
      title,
      arguments: [document.uri, range, fixable.map((x) => x.norm)],
    };
    return [action];
  }
}

/** 执行 Quick Fix 命令时根据文档、位置与诊断组装提示词（含上下各 8 行代码上下文）。 */
export async function buildDiagnosticFixPrompt(
  uri: vscode.Uri,
  range: vscode.Range,
  diagnostics: QuickFixDiagnostic[],
): Promise<string> {
  const doc = await vscode.workspace.openTextDocument(uri);
  const start = Math.max(0, range.start.line - 8);
  const end = Math.min(doc.lineCount - 1, range.end.line + 8);
  const snippetRange = new vscode.Range(start, 0, end, doc.lineAt(end).text.length);
  const snippet = doc.getText(snippetRange);
  const relativePath = vscode.workspace.asRelativePath(uri, false);

  return buildQuickFixPrompt({
    relativePath,
    languageId: doc.languageId,
    diagnostics,
    snippet,
    snippetStartLine: start + 1,
  });
}

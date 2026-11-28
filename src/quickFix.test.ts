import { describe, expect, it } from 'vitest';
import { buildQuickFixPrompt, filterFixableDiagnostics, quickFixTitle } from './quickFix';

describe('quickFix（报错行快速修复纯逻辑）', () => {
  it('只保留 error 与 warning，过滤 info 与 hint', () => {
    const res = filterFixableDiagnostics([
      { severity: 'hint', message: 'unused', startLine: 1, endLine: 1 },
      { severity: 'info', message: 'note', startLine: 2, endLine: 2 },
      {
        severity: 'error',
        message: 'Cannot find name x',
        source: 'ts',
        code: 2304,
        startLine: 5,
        endLine: 5,
      },
      { severity: 'warning', message: 'deprecated', startLine: 6, endLine: 6 },
    ]);
    expect(res).toHaveLength(2);
    expect(res.map((d) => d.severity)).toEqual(['error', 'warning']);
  });

  it('quickFixTitle 区分单个与多个问题', () => {
    expect(quickFixTitle(1)).toBe('用 CodeHelm 修复此问题');
    expect(quickFixTitle(3)).toBe('用 CodeHelm 修复此处的 3 个问题');
  });

  it('buildQuickFixPrompt 输出包含文件路径、诊断详情与代码片段', () => {
    const prompt = buildQuickFixPrompt({
      relativePath: 'src/app.ts',
      languageId: 'typescript',
      diagnostics: [
        {
          severity: 'error',
          message: "Type 'string' is not assignable to type 'number'.",
          source: 'ts',
          code: 2322,
          startLine: 12,
          endLine: 12,
        },
      ],
      snippet: 'const count: number = "42";',
      snippetStartLine: 10,
    });
    expect(prompt).toContain('src/app.ts');
    expect(prompt).toContain('[错误] L12 (ts 2322)');
    expect(prompt).toContain("Type 'string' is not assignable to type 'number'.");
    expect(prompt).toContain('```typescript');
    expect(prompt).toContain('const count: number = "42";');
  });
});

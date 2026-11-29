import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadProjectRulesSection } from './projectRules';

describe('projectRules（AGENTS.md / .codehelm/rules.md 自动加载）', () => {
  const temps: string[] = [];

  function mkWs(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-rules-'));
    temps.push(dir);
    return dir;
  }

  afterEach(() => {
    while (temps.length) {
      const d = temps.pop();
      if (d) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('无规则文件或全为空白时返回 undefined（提示词一字不加）', () => {
    const ws = mkWs();
    expect(loadProjectRulesSection(ws)).toBeUndefined();
    fs.writeFileSync(path.join(ws, 'AGENTS.md'), '   \n\t  ', 'utf8');
    expect(loadProjectRulesSection(ws)).toBeUndefined();
  });

  it('加载工作区根 AGENTS.md 并标注安全优先级说明', () => {
    const ws = mkWs();
    fs.writeFileSync(path.join(ws, 'AGENTS.md'), '# 规范\n- 使用 pnpm\n- 严格类型检查', 'utf8');
    const r = loadProjectRulesSection(ws);
    expect(r).toBeTruthy();
    expect(r?.sources).toEqual(['AGENTS.md']);
    expect(r?.truncated).toBe(false);
    expect(r?.section).toContain('## 项目规范（来自 AGENTS.md）');
    expect(r?.section).toContain('使用 pnpm');
    expect(r?.section).toContain('不得绕过安全审批或路径限制');
  });

  it('同时存在 AGENTS.md 与 .codehelm/rules.md 时按顺序合并', () => {
    const ws = mkWs();
    fs.writeFileSync(path.join(ws, 'AGENTS.md'), '规则 A', 'utf8');
    fs.mkdirSync(path.join(ws, '.codehelm'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.codehelm', 'rules.md'), '规则 B', 'utf8');

    const r = loadProjectRulesSection(ws);
    expect(r?.sources).toEqual(['AGENTS.md', '.codehelm/rules.md']);
    expect(r?.section).toContain('### 来自 AGENTS.md');
    expect(r?.section).toContain('### 来自 .codehelm/rules.md');
    expect(r?.section.indexOf('规则 A')).toBeLessThan(r!.section.indexOf('规则 B'));
  });

  it('超长规则按 maxChars 上限截断并显式标注', () => {
    const ws = mkWs();
    fs.writeFileSync(path.join(ws, 'AGENTS.md'), 'X'.repeat(800), 'utf8');
    const r = loadProjectRulesSection(ws, { maxChars: 250 });
    expect(r?.truncated).toBe(true);
    expect(r?.chars).toBe(250);
    expect(r?.section).toContain('已按 250 字符上限截断');
  });
});

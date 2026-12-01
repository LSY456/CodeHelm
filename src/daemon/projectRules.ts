/**
 * 项目级规则文件自动加载（`AGENTS.md` / `.codehelm/rules.md`）。
 *
 * 与长期记忆（`.codehelm/memory.json`）的分工：
 *  - 长期记忆是「个人在本地批准的偏好」，不入 Git；
 *  - 项目规则文件是「随仓库共享的团队工程规范」（`AGENTS.md` 为业界通用事实标准，
 *    `.codehelm/rules.md` 为 CodeHelm 专属补充）。
 *
 * 安全与预算约束：
 *  - 一律经 `assertPathInside` + `readTextCapped` 读取：拒绝指向工作区外的符号链接、
 *    不把超大文件整份读进内存；
 *  - 注入正文带硬上限 `MAX_PROJECT_RULES_CHARS`（6000 字），超长时显式标注已截断；
 *  - 规则不存在或为空时返回 `undefined`，系统提示词一字不加，不影响既有行为。
 */
import * as fs from 'fs';
import * as path from 'path';
import { assertPathInside } from './paths';
import { readTextCapped } from './tools';

/** 按优先级查找的候选规则文件（相对工作区主根）。 */
export const PROJECT_RULE_FILES = ['AGENTS.md', path.join('.codehelm', 'rules.md')] as const;

/** 注入系统提示词的字符上限，防止巨型文档挤爆上下文窗口。 */
export const MAX_PROJECT_RULES_CHARS = 6_000;

/** 读盘单文件上限（字节），足够覆盖中文 UTF-8 与截取预算。 */
const MAX_RULE_FILE_BYTES = 32 * 1024;

export interface ProjectRulesSection {
  /** 拼入系统提示词的完整段落 */
  section: string;
  /** 命中的规则文件名（相对路径，用于迹线审计） */
  sources: string[];
  /** 注入字符数（正文合计） */
  chars: number;
  /** 是否因超出上限被截断 */
  truncated: boolean;
}

/**
 * 读取工作区项目规则文件并组装为系统提示词段落。
 * 找不到任何规则文件或内容全为空白时返回 `undefined`。
 */
export function loadProjectRulesSection(
  workspaceRoot: string,
  opts: { maxChars?: number } = {},
): ProjectRulesSection | undefined {
  if (!workspaceRoot) return undefined;
  const maxChars = Math.max(200, Math.floor(opts.maxChars ?? MAX_PROJECT_RULES_CHARS));

  const blocks: { source: string; body: string }[] = [];
  let remaining = maxChars;
  let truncated = false;

  for (const rel of PROJECT_RULE_FILES) {
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    const candidate = path.join(workspaceRoot, rel);
    if (!fs.existsSync(candidate)) continue;
    let resolved: string;
    try {
      // 防工作区内符号链接指向工作区外敏感文件
      resolved = assertPathInside(workspaceRoot, candidate);
    } catch {
      continue;
    }
    let read;
    try {
      read = readTextCapped(resolved, MAX_RULE_FILE_BYTES);
    } catch {
      continue;
    }
    const cleaned = read.content.replace(/\r\n/g, '\n').trim();
    if (!cleaned) continue;

    if (read.truncated) truncated = true;
    const label = rel.replace(/\\/g, '/');
    if (cleaned.length > remaining) {
      blocks.push({ source: label, body: cleaned.slice(0, remaining).trimEnd() });
      remaining = 0;
      truncated = true;
    } else {
      blocks.push({ source: label, body: cleaned });
      remaining -= cleaned.length;
    }
  }

  if (blocks.length === 0) return undefined;

  const sources = blocks.map((b) => b.source);
  const chars = blocks.reduce((sum, b) => sum + b.body.length, 0);
  const body =
    blocks.length === 1
      ? blocks[0].body
      : blocks.map((b) => `### 来自 ${b.source}\n${b.body}`).join('\n\n');

  const lines = [
    `## 项目规范（来自 ${sources.join('、')}）`,
    '以下规范由当前工作区提供；若与用户本轮明确指令冲突，以本轮指令为准，且不得绕过安全审批或路径限制：',
    '',
    body,
  ];
  if (truncated) {
    lines.push('', `（注：项目规则内容较长，已按 ${maxChars} 字符上限截断）`);
  }

  return {
    section: lines.join('\n'),
    sources,
    chars,
    truncated,
  };
}

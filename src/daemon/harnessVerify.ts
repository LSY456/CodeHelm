/**
 * Harness 验证命令自动探测与高信噪比摘要格式化（Spec 006）。
 *
 * 职责：
 *  - `detectVerifyCommands`：优先采用 `.codehelm/harness.json` 中显式配置的 `verify`；
 *    未配置时按工作区特征文件自动探测 Node / Rust / Go / Python 校验命令；
 *  - `formatVerifyDigest`：将多条校验结果压缩为紧凑摘要（PASS/FAIL、耗时、退出码），
 *    仅在失败项附带最后 `maxTailLines`（默认 35）行关键输出，防止测试日志刷爆模型上下文。
 */
import * as fs from 'fs';
import * as path from 'path';
import type { HarnessConfig } from './harnessConfig';
import { assertPathInside } from './paths';
import { readTextCapped } from './tools';

export interface VerifyCommandSpec {
  name: string;
  command: string;
  source: 'harness' | 'package.json' | 'cargo' | 'go' | 'python';
}

export interface VerifyCheckResult {
  name: string;
  command: string;
  ok: boolean;
  exitCode: number;
  durationMs: number;
  output: string;
  truncated?: boolean;
}

export const DEFAULT_VERIFY_TAIL_LINES = 35;

/** 自动探测 `package.json` 时按优先级检查的脚本名。 */
const PACKAGE_JSON_VERIFY_SCRIPTS = ['typecheck', 'lint', 'test'] as const;

const MAX_PACKAGE_JSON_BYTES = 256 * 1024;

function existsInsideWorkspace(workspaceRoot: string, relFile: string): string | null {
  const candidate = path.join(workspaceRoot, relFile);
  if (!fs.existsSync(candidate)) return null;
  try {
    const resolved = assertPathInside(workspaceRoot, candidate);
    if (!fs.statSync(resolved).isFile()) return null;
    return resolved;
  } catch {
    return null;
  }
}

/**
 * 探测工作区待执行的验证命令列表。
 * 优先使用 `harnessConfig.verify`；未配置时自动探测 `package.json`、`Cargo.toml`、`go.mod`、`pyproject.toml`。
 */
export function detectVerifyCommands(
  workspaceRoot: string,
  harnessConfig?: HarnessConfig,
): VerifyCommandSpec[] {
  if (harnessConfig?.verify) {
    const configured: VerifyCommandSpec[] = [];
    for (const [rawName, rawCmd] of Object.entries(harnessConfig.verify)) {
      const name = rawName.trim();
      const command = typeof rawCmd === 'string' ? rawCmd.trim() : '';
      if (name && command) {
        configured.push({ name, command, source: 'harness' });
      }
    }
    if (configured.length > 0) {
      return configured;
    }
  }

  if (!workspaceRoot) return [];

  const detected: VerifyCommandSpec[] = [];

  // 1. Node.js / TypeScript: package.json -> scripts.{typecheck, lint, test}
  const pkgPath = existsInsideWorkspace(workspaceRoot, 'package.json');
  if (pkgPath) {
    try {
      const read = readTextCapped(pkgPath, MAX_PACKAGE_JSON_BYTES);
      if (!read.truncated) {
        const parsed = JSON.parse(read.content) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const scripts = (parsed as { scripts?: unknown }).scripts;
          if (scripts && typeof scripts === 'object' && !Array.isArray(scripts)) {
            const scriptMap = scripts as Record<string, unknown>;
            for (const scriptName of PACKAGE_JSON_VERIFY_SCRIPTS) {
              const val = scriptMap[scriptName];
              if (typeof val === 'string' && val.trim().length > 0) {
                detected.push({
                  name: scriptName,
                  command: `npm run ${scriptName}`,
                  source: 'package.json',
                });
              }
            }
          }
        }
      }
    } catch {
      // package.json 损坏时静默跳过，不影响其它生态探测
    }
  }

  // 2. Rust: Cargo.toml -> cargo check / cargo test
  if (existsInsideWorkspace(workspaceRoot, 'Cargo.toml')) {
    detected.push(
      { name: 'cargo-check', command: 'cargo check', source: 'cargo' },
      { name: 'cargo-test', command: 'cargo test', source: 'cargo' },
    );
  }

  // 3. Go: go.mod -> go test ./...
  if (existsInsideWorkspace(workspaceRoot, 'go.mod')) {
    detected.push({ name: 'go-test', command: 'go test ./...', source: 'go' });
  }

  // 4. Python: pyproject.toml -> pytest -q
  if (existsInsideWorkspace(workspaceRoot, 'pyproject.toml')) {
    detected.push({ name: 'pytest', command: 'pytest -q', source: 'python' });
  }

  return detected;
}

/**
 * 将多条验证结果压缩为高信噪比摘要。
 * 每项包含状态（PASS/FAIL）、退出码与耗时；失败项附带最后 `maxTailLines`（默认 35）行输出。
 */
export function formatVerifyDigest(
  results: VerifyCheckResult[],
  maxTailLines: number = DEFAULT_VERIFY_TAIL_LINES,
): string {
  if (!Array.isArray(results) || results.length === 0) {
    return '验证摘要：0/0 通过（无待执行校验项）';
  }

  const tailLimit = Number.isFinite(maxTailLines)
    ? Math.max(1, Math.floor(maxTailLines))
    : DEFAULT_VERIFY_TAIL_LINES;

  const total = results.length;
  const passed = results.filter((r) => r.ok).length;
  const failed = total - passed;

  const lines: string[] = [
    `验证摘要：${passed}/${total} 通过${failed > 0 ? `，${failed} 项失败` : ''}`,
  ];

  for (const r of results) {
    const status = r.ok ? 'PASS' : 'FAIL';
    const durationMs = Number.isFinite(r.durationMs) ? Math.max(0, Math.round(r.durationMs)) : 0;
    const truncatedTag = r.truncated ? ', output=truncated' : '';
    lines.push(
      `- [${status}] ${r.name} (${r.command}) | exit=${r.exitCode} | ${durationMs}ms${truncatedTag}`,
    );

    if (!r.ok) {
      const normalized = (r.output ?? '').replace(/\r\n/g, '\n').trimEnd();
      if (!normalized) {
        lines.push('  (无输出)');
        continue;
      }
      const outLines = normalized.split('\n');
      let shown = outLines;
      if (outLines.length > tailLimit) {
        const omitted = outLines.length - tailLimit;
        shown = outLines.slice(-tailLimit);
        lines.push(`  ...（已省略前 ${omitted} 行，仅展示最后 ${tailLimit} 行）`);
      }
      for (const l of shown) {
        lines.push(`  | ${l}`);
      }
    }
  }

  return lines.join('\n');
}

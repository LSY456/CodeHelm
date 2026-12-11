/**
 * 声明式外部插件钩子加载与注册（Spec 008 Step 1）。
 *
 * 配置文件位于 `<workspaceRoot>/.codehelm/hooks.json`：
 *  - 缺失时静默返回空规则集；损坏 JSON 或非法字段一律降级并记入 `warnings`；
 *  - 安全红线（fail-closed）：所有外部钩子命令在加载与执行前都必须通过
 *    `evaluateCommandPolicy(command, {})` 与 `isDevModeAutoApprovable(command)` 双重校验，
 *    拒绝复合 shell、写盘与高危命令；执行经由 `CommandSandbox` 剥离敏感环境变量。
 */
import * as fs from 'fs';
import * as path from 'path';
import { assertPathInside } from './paths';
import type { CommandSandbox } from './sandbox';
import { LifecycleHookSlot, ServiceDescriptor, ServiceRegistry } from './serviceRegistry';
import {
  CommandRunner,
  evaluateCommandPolicy,
  executeCommand,
  isDevModeAutoApprovable,
  readTextCapped,
} from './tools';

export type DeclarativeHookEvent = 'beforeTool' | 'afterTool' | 'onSessionEnd';

export interface DeclarativeHookRule {
  name: string;
  event: DeclarativeHookEvent;
  command: string;
  toolMatch?: string;
  timeoutMs?: number;
  enabled?: boolean;
}

export interface LoadedDeclarativeHooks {
  hooks: DeclarativeHookRule[];
  source?: string;
  warnings: string[];
}

export const DECLARATIVE_HOOKS_REL_PATH = path.join('.codehelm', 'hooks.json');
export const MAX_DECLARATIVE_HOOKS = 16;
export const MIN_HOOK_TIMEOUT_MS = 500;
export const MAX_HOOK_TIMEOUT_MS = 15_000;
export const DEFAULT_HOOK_TIMEOUT_MS = 5_000;

const MAX_HOOKS_CONFIG_BYTES = 64 * 1024;
const VALID_HOOK_EVENTS = new Set<DeclarativeHookEvent>([
  'beforeTool',
  'afterTool',
  'onSessionEnd',
]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 校验钩子命令是否同时满足命令策略与开发模式安全只读/验证命令白名单（fail-closed）。 */
function validateHookCommand(command: string): { ok: true } | { ok: false; reason: string } {
  const policy = evaluateCommandPolicy(command, {});
  if (!policy.allowed) {
    return { ok: false, reason: policy.reason ?? '未通过命令安全策略校验' };
  }
  if (!isDevModeAutoApprovable(command)) {
    return {
      ok: false,
      reason: '仅允许安全只读或本机验证命令（禁止复合 shell、写盘与高危命令）',
    };
  }
  return { ok: true };
}

/**
 * 匹配工具名称与声明式 `toolMatch` 模式：
 *  - 未声明、空串或 `*` 匹配全部工具；
 *  - 支持精确名与简单 `*` 通配符（例如 `edit_*`、`*_file`、`*search*`）。
 */
export function matchesToolPattern(toolName: string, pattern?: string): boolean {
  if (pattern === undefined) return true;
  const trimmed = pattern.trim();
  if (!trimmed || trimmed === '*') return true;
  if (!toolName) return false;
  if (!trimmed.includes('*')) return toolName === trimmed;
  const escaped = trimmed
    .split('*')
    .map((seg) => seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${escaped}$`).test(toolName);
}

/**
 * 读取并校验 `<workspaceRoot>/.codehelm/hooks.json`。
 * 缺失静默返回 `{ hooks: [], warnings: [] }`；非法配置或高危命令按 fail-closed 拦截并记入 `warnings`。
 */
export function loadDeclarativeHooks(workspaceRoot: string): LoadedDeclarativeHooks {
  if (!workspaceRoot) {
    return { hooks: [], warnings: [] };
  }

  const candidate = path.join(workspaceRoot, DECLARATIVE_HOOKS_REL_PATH);
  if (!fs.existsSync(candidate)) {
    return { hooks: [], warnings: [] };
  }

  const source = DECLARATIVE_HOOKS_REL_PATH.replace(/\\/g, '/');
  const warnings: string[] = [];

  let resolved: string;
  try {
    resolved = assertPathInside(workspaceRoot, candidate);
  } catch (e) {
    warnings.push(
      `已忽略 ${source}：路径校验失败（${e instanceof Error ? e.message : String(e)}）`,
    );
    return { hooks: [], source, warnings };
  }

  let read: ReturnType<typeof readTextCapped>;
  try {
    read = readTextCapped(resolved, MAX_HOOKS_CONFIG_BYTES);
  } catch (e) {
    warnings.push(`已忽略 ${source}：读取失败（${e instanceof Error ? e.message : String(e)}）`);
    return { hooks: [], source, warnings };
  }

  if (read.truncated) {
    warnings.push(`已忽略 ${source}：文件超过 ${MAX_HOOKS_CONFIG_BYTES} 字节上限`);
    return { hooks: [], source, warnings };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(read.content);
  } catch (e) {
    warnings.push(
      `解析 ${source} 失败（已降级为空钩子集）：${e instanceof Error ? e.message : String(e)}`,
    );
    return { hooks: [], source, warnings };
  }

  if (!isPlainObject(parsed)) {
    warnings.push(`已忽略 ${source}：顶层内容必须为 JSON 对象`);
    return { hooks: [], source, warnings };
  }

  if (parsed.hooks === undefined) {
    return { hooks: [], source, warnings };
  }

  if (!Array.isArray(parsed.hooks)) {
    warnings.push(`${source} 中 hooks 字段必须为数组，已忽略`);
    return { hooks: [], source, warnings };
  }

  const hooks: DeclarativeHookRule[] = [];
  const seenNames = new Set<string>();
  let overflowed = false;

  for (let i = 0; i < parsed.hooks.length; i += 1) {
    const raw = parsed.hooks[i];
    if (!isPlainObject(raw)) {
      warnings.push(`hooks[${i}] 必须为对象，已跳过`);
      continue;
    }

    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!name) {
      warnings.push(`hooks[${i}] 缺少有效的非空 name，已跳过`);
      continue;
    }
    if (seenNames.has(name)) {
      warnings.push(`钩子 "${name}" 名称重复，已跳过`);
      continue;
    }
    seenNames.add(name);

    if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
      warnings.push(`钩子 "${name}" 的 enabled 必须为布尔值，已跳过`);
      continue;
    }
    if (raw.enabled === false) {
      continue;
    }

    if (
      typeof raw.event !== 'string' ||
      !VALID_HOOK_EVENTS.has(raw.event as DeclarativeHookEvent)
    ) {
      warnings.push(
        `钩子 "${name}" 的 event 无效（期望 'beforeTool' | 'afterTool' | 'onSessionEnd'），已跳过`,
      );
      continue;
    }
    const event = raw.event as DeclarativeHookEvent;

    const command = typeof raw.command === 'string' ? raw.command.trim() : '';
    if (!command) {
      warnings.push(`钩子 "${name}" 缺少有效的非空 command，已跳过`);
      continue;
    }

    let toolMatch: string | undefined;
    if (raw.toolMatch !== undefined) {
      if (typeof raw.toolMatch !== 'string') {
        warnings.push(`钩子 "${name}" 的 toolMatch 必须为字符串，已跳过`);
        continue;
      }
      const trimmedMatch = raw.toolMatch.trim();
      if (trimmedMatch) toolMatch = trimmedMatch;
    }

    let timeoutMs = DEFAULT_HOOK_TIMEOUT_MS;
    if (raw.timeoutMs !== undefined) {
      if (typeof raw.timeoutMs !== 'number' || !Number.isFinite(raw.timeoutMs)) {
        warnings.push(
          `钩子 "${name}" 的 timeoutMs 必须为有限数字，已回退默认值 ${DEFAULT_HOOK_TIMEOUT_MS}ms`,
        );
      } else {
        const floored = Math.floor(raw.timeoutMs);
        const clamped = Math.min(MAX_HOOK_TIMEOUT_MS, Math.max(MIN_HOOK_TIMEOUT_MS, floored));
        if (clamped !== raw.timeoutMs) {
          warnings.push(
            `钩子 "${name}" 的 timeoutMs=${raw.timeoutMs} 超出范围 [${MIN_HOOK_TIMEOUT_MS}, ${MAX_HOOK_TIMEOUT_MS}] 或非整数，已钳制为 ${clamped}`,
          );
        }
        timeoutMs = clamped;
      }
    }

    const check = validateHookCommand(command);
    if (!check.ok) {
      warnings.push(`已拒绝钩子 "${name}"（${command}）：${check.reason}`);
      continue;
    }

    if (hooks.length >= MAX_DECLARATIVE_HOOKS) {
      overflowed = true;
      continue;
    }

    hooks.push({
      name,
      event,
      command,
      ...(toolMatch !== undefined ? { toolMatch } : {}),
      timeoutMs,
      enabled: true,
    });
  }

  if (overflowed) {
    warnings.push(`hooks 最多支持 ${MAX_DECLARATIVE_HOOKS} 条规则，超出部分已忽略`);
  }

  return { hooks, source, warnings };
}

/**
 * 加载工作区声明式钩子并注册到 `ServiceRegistry`：
 *  - 每条有效规则挂载为对应阶段的 `LifecycleHookSlot`；
 *  - 执行前复检安全策略并经沙箱运行，非零退出码抛错由 `ServiceRegistry` 隔离为告警；
 *  - 注册/更新 `declarativeHooks` 服务描述符以反映加载状态与告警。
 */
export const DECLARATIVE_HOOK_GROUP = 'declarative';

export function registerDeclarativeHooks(
  registry: ServiceRegistry,
  workspaceRoot: string,
  opts?: { sandbox?: CommandSandbox; commandRunner?: CommandRunner },
): LoadedDeclarativeHooks {
  const loaded = loadDeclarativeHooks(workspaceRoot);
  const nextSlots: LifecycleHookSlot[] = [];

  for (const rule of loaded.hooks) {
    const runRule = async (): Promise<void> => {
      const check = validateHookCommand(rule.command);
      if (!check.ok) {
        throw new Error(`命令未通过安全策略校验：${check.reason}`);
      }
      const timeoutMs = rule.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS;
      const res = await executeCommand(rule.command, workspaceRoot, {
        timeoutMs,
        sandbox: opts?.sandbox,
        runner: opts?.commandRunner,
      });
      if (!res.ok) {
        const detail = res.output.trim().slice(0, 300) || '(无输出)';
        throw new Error(`命令执行失败（${rule.command}）：${detail}`);
      }
    };

    const slot: LifecycleHookSlot = { name: rule.name, group: DECLARATIVE_HOOK_GROUP };
    if (rule.event === 'beforeTool') {
      slot.beforeTool = async (tool) => {
        if (!matchesToolPattern(tool, rule.toolMatch)) return;
        await runRule();
      };
    } else if (rule.event === 'afterTool') {
      slot.afterTool = async (tool) => {
        if (!matchesToolPattern(tool, rule.toolMatch)) return;
        await runRule();
      };
    } else {
      slot.onSessionEnd = async () => {
        await runRule();
      };
    }
    nextSlots.push(slot);
  }
  registry.replaceHooksByGroup(DECLARATIVE_HOOK_GROUP, nextSlots);

  const status: ServiceDescriptor['status'] =
    loaded.warnings.length > 0 ? 'degraded' : loaded.hooks.length > 0 ? 'ready' : 'disabled';

  registry.registerService('declarativeHooks', loaded, {
    kind: 'hook',
    description: '声明式工作区生命周期钩子（.codehelm/hooks.json）',
    status,
    meta: {
      source: loaded.source ?? null,
      count: loaded.hooks.length,
      warnings: [...loaded.warnings],
    },
  });

  return loaded;
}

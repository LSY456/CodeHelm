/**
 * 守护进程服务注册表与扩展槽（Spec 007）。
 *
 * 提供轻量级运行时服务容器（注册、查询、逆序释放）与三类隔离扩展槽：
 *  - ToolSlot：可插拔工具定义与执行器；
 *  - ContextSlot：按优先级排序、带字符预算与异常隔离的上下文提供器；
 *  - LifecycleHookSlot：工具与会话生命周期钩子（异常隔离、返回告警不阻断主循环）。
 */
import { ToolDefinition } from './model';

export interface ServiceDescriptor {
  name: string;
  kind: 'core' | 'tool' | 'context' | 'hook';
  description?: string;
  status: 'ready' | 'degraded' | 'disabled';
  meta?: Record<string, unknown>;
}

export interface ToolSlot {
  name: string;
  definition: ToolDefinition;
  readOnly?: boolean;
  handler: (input: Record<string, unknown>) => Promise<{ ok: boolean; text: string }>;
}

export interface ContextSlot {
  name: string;
  priority: number;
  maxChars?: number;
  provide: () => Promise<string> | string;
}

export interface LifecycleHookSlot {
  name: string;
  /** 可选来源分组（如 `'declarative'`），用于按组热重载替换而不影响其它来源钩子。 */
  group?: string;
  beforeTool?: (tool: string, input: Record<string, unknown>) => Promise<void> | void;
  afterTool?: (tool: string, ok: boolean, durationMs: number) => Promise<void> | void;
  onSessionEnd?: (reason: string) => Promise<void> | void;
}

export interface RuntimeServicesSnapshot {
  services: ServiceDescriptor[];
  tools: Array<{ name: string; readOnly: boolean }>;
  contextProviders: string[];
  hooks: string[];
}

export interface ContextCollectionResult {
  section: string;
  sources: Array<{ name: string; chars: number }>;
}

interface ServiceEntry {
  instance: unknown;
  desc: ServiceDescriptor;
  dispose?: () => void | Promise<void>;
}

const DEFAULT_CONTEXT_BUDGET = 8_000;

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class ServiceRegistry {
  private readonly services = new Map<string, ServiceEntry>();
  private readonly tools = new Map<string, ToolSlot>();
  private readonly contextSlots = new Map<string, ContextSlot>();
  private readonly hooks = new Map<string, LifecycleHookSlot>();

  registerService<T>(
    name: string,
    instance: T,
    desc?: Partial<ServiceDescriptor>,
    dispose?: () => void | Promise<void>,
  ): void {
    const normalized: ServiceDescriptor = {
      name,
      kind: desc?.kind ?? 'core',
      status: desc?.status ?? 'ready',
      ...(desc?.description !== undefined ? { description: desc.description } : {}),
      ...(desc?.meta !== undefined ? { meta: { ...desc.meta } } : {}),
    };
    if (this.services.has(name)) {
      this.services.delete(name);
    }
    this.services.set(name, { instance, desc: normalized, dispose });
  }

  getService<T>(name: string): T | undefined {
    return this.services.get(name)?.instance as T | undefined;
  }

  hasService(name: string): boolean {
    return this.services.has(name);
  }

  async disposeAll(): Promise<void> {
    const entries = Array.from(this.services.values()).reverse();
    this.services.clear();
    for (const entry of entries) {
      if (!entry.dispose) continue;
      try {
        await entry.dispose();
      } catch {
        // 单点释放异常不阻断其它服务清理
      }
    }
  }

  registerTool(slot: ToolSlot): void {
    this.tools.set(slot.name, slot);
  }

  getTool(name: string): ToolSlot | undefined {
    return this.tools.get(name);
  }

  listTools(): ToolSlot[] {
    return Array.from(this.tools.values());
  }

  registerContextProvider(slot: ContextSlot): void {
    this.contextSlots.set(slot.name, slot);
  }

  async collectContext(maxTotalChars = DEFAULT_CONTEXT_BUDGET): Promise<ContextCollectionResult> {
    if (maxTotalChars <= 0 || this.contextSlots.size === 0) {
      return { section: '', sources: [] };
    }

    const ordered = Array.from(this.contextSlots.values()).sort((a, b) => a.priority - b.priority);
    const parts: string[] = [];
    const sources: Array<{ name: string; chars: number }> = [];
    let used = 0;

    for (const slot of ordered) {
      const sepLen = parts.length > 0 ? 2 : 0;
      const remaining = maxTotalChars - used - sepLen;
      if (remaining <= 0) break;

      let raw: string;
      try {
        raw = await slot.provide();
      } catch {
        continue;
      }

      if (typeof raw !== 'string') continue;
      let text = raw.trim();
      if (!text) continue;

      if (slot.maxChars !== undefined) {
        if (slot.maxChars <= 0) continue;
        if (text.length > slot.maxChars) {
          text = text.slice(0, slot.maxChars);
        }
      }

      if (text.length > remaining) {
        text = text.slice(0, remaining);
      }

      if (!text) continue;
      parts.push(text);
      sources.push({ name: slot.name, chars: text.length });
      used += sepLen + text.length;
    }

    return { section: parts.join('\n\n'), sources };
  }

  registerHook(slot: LifecycleHookSlot): void {
    this.hooks.set(slot.name, slot);
  }

  /** 按分组原子替换该组全部钩子，保留其它分组与未分组钩子，避免热重载或切换工作区残留旧钩子。 */
  replaceHooksByGroup(group: string, slots: LifecycleHookSlot[]): void {
    for (const [name, existing] of this.hooks.entries()) {
      if (existing.group === group) {
        this.hooks.delete(name);
      }
    }
    for (const slot of slots) {
      this.hooks.set(slot.name, { ...slot, group });
    }
  }

  private async runHooks(
    stage: 'beforeTool' | 'afterTool' | 'onSessionEnd',
    invoke: (slot: LifecycleHookSlot) => Promise<void> | void | undefined,
  ): Promise<string[]> {
    const warnings: string[] = [];
    for (const slot of this.hooks.values()) {
      try {
        await invoke(slot);
      } catch (err) {
        warnings.push(`hook "${slot.name}" (${stage}) failed: ${formatError(err)}`);
      }
    }
    return warnings;
  }

  runBeforeTool(tool: string, input: Record<string, unknown>): Promise<string[]> {
    return this.runHooks('beforeTool', (slot) => slot.beforeTool?.(tool, input));
  }

  runAfterTool(tool: string, ok: boolean, durationMs: number): Promise<string[]> {
    return this.runHooks('afterTool', (slot) => slot.afterTool?.(tool, ok, durationMs));
  }

  runSessionEnd(reason: string): Promise<string[]> {
    return this.runHooks('onSessionEnd', (slot) => slot.onSessionEnd?.(reason));
  }

  snapshot(): RuntimeServicesSnapshot {
    const services: ServiceDescriptor[] = Array.from(this.services.values()).map(({ desc }) => ({
      name: desc.name,
      kind: desc.kind,
      status: desc.status,
      ...(desc.description !== undefined ? { description: desc.description } : {}),
      ...(desc.meta !== undefined ? { meta: { ...desc.meta } } : {}),
    }));
    const tools = Array.from(this.tools.values()).map((t) => ({
      name: t.name,
      readOnly: Boolean(t.readOnly),
    }));
    const contextProviders = Array.from(this.contextSlots.values())
      .sort((a, b) => a.priority - b.priority)
      .map((c) => c.name);
    const hooks = Array.from(this.hooks.keys());
    return { services, tools, contextProviders, hooks };
  }
}

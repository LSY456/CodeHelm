/**
 * 真实 Agent 的工具分派与结果格式化。
 *
 * 从 `realAgent.ts` 拆出：负责只读工具、写入审批、长期记忆、bash 流式执行、
 * 任务清单、只读子代理、工程校验与扩展槽自定义工具的分派与格式化。
 */
import * as path from 'path';
import {
  CompactionMode,
  EVENTS,
  EventApprovalRequest,
  EventFilePatchPending,
  TrajectoryErrorKind,
  TrajectoryMeta,
} from '../../shared/protocol';
import { AgentCapabilities, AgentContext, makePatchEnv } from './agent';
import { isProtectedPath, type HarnessConfig } from './harnessConfig';
import { detectVerifyCommands, formatVerifyDigest, type VerifyCheckResult } from './harnessVerify';
import type { ChatModel } from './model';
import { applyMultiPatch, normalizePatchEdits } from './multiPatch';
import { applyPatchDecision, describePatchOutcome } from './patchApply';
import { RepoMapIndex } from './repoMap';
import type { CommandSandbox } from './sandbox';
import type { ServiceRegistry } from './serviceRegistry';
import { runReadOnlySubagent } from './subagent';
import {
  formatTodosForPrompt,
  normalizeTodos,
  summarizeTodoProgress,
  type TodoItem,
} from './todoState';
import type { ToolCall } from './toolcall';
import { WRITE_TOOLS } from './toolSchemas';
import {
  classifyCommandRisk,
  CommandPolicy,
  CommandRunner,
  evaluateCommandPolicy,
  executeCommand,
  FileRangeResult,
  globFiles,
  GrepResult,
  grepFiles,
  isDevModeAutoApprovable,
  listDirectory,
  MAX_RANGE_FILE_BYTES,
  resolveTarget,
  riskReason,
  sliceLines,
} from './tools';
import { redactSecrets } from './trajectoryStore';
// 只借「将来会落成什么粒度」这一个纯函数：审批卡文案与落盘规则必须同源（批次 11-4）。
// trust.ts 只依赖 shared/protocol 与 fs/path，不引入 runtime 依赖，也不会与 server.ts 成环。
import { buildRuleForCommand } from './trust';

export interface RealAgentConfig {
  model: ChatModel;
  /** 高危命令策略；无论是否配置，内置高危拒绝规则（DEFAULT_DENY_PATTERNS）都会生效 */
  commandPolicy?: CommandPolicy;
  /** 命令执行器（测试注入；缺省 child_process） */
  commandRunner?: CommandRunner;
  /** 工具调用轮数上限，防止死循环 */
  maxToolRounds?: number;
  /**
   * 写入类工具的**连续**失败阈值（批次 11-2）。undefined = 用协议缺省。
   * 只数 `write_file` / `apply_patch` 的系统侧失败，见 `isCountableWriteFailure`。
   */
  maxWriteFailures?: number;
  /**
   * 单轮工具调用的执行上限（宿主侧硬约束）。undefined = 用协议缺省。
   * 超出的调用不执行，但仍会逐条补一条"未执行"的工具结果，保持调用/响应配对。
   */
  maxToolCallsPerRound?: number;
  /**
   * 整场会话的累计 token 预算。undefined = 用协议缺省；`<= 0` = 关闭该闸门。
   * 达上限后不再发起工具轮请求，只补一次收束回答。
   */
  maxSessionTokens?: number;
  /** 工具读取单文件上限（字节） */
  maxReadBytes?: number;
  /** 上下文 token 预算（发送前裁剪历史，防止超出模型上下文窗口） */
  maxContextTokens?: number;
  /** 长会话上下文自动压缩策略（auto / deterministic / off）；缺省 DEFAULT_COMPACTION_MODE */
  compactionMode?: CompactionMode;
  /** 模型请求空闲超时（ms，P0-3）：距上一增量超过该时长即中断；<= 0 关闭。缺省 60s。 */
  idleTimeoutMs?: number;
  /** 采样温度（0–2）；undefined = 沿用模型层缺省，即不改动既有行为 */
  temperature?: number;
  /** 单次输出上限（max_tokens）；undefined / <= 0 = 不发送该字段，由服务端决定 */
  maxTokens?: number;
  /** 命令沙箱（P3.5+）：可选，缺省 executeCommand 内部兜底 ProcessSandbox */
  sandbox?: CommandSandbox;
  /** Spec 007：可选服务化扩展槽（注入自定义工具、上下文提供者与生命周期钩子） */
  serviceRegistry?: ServiceRegistry;
}

/**
 * `dispatchTool` 的结构化结果（批次 11-2）。
 *
 * 此前它返回 `Promise<string>`：成功与失败都只是一段文本，调用方想知道"这次到底成没成"
 * 只能去解析返回文案（`"写入失败："`、`"… 失败："`…）—— 那是脆的，改一句文案就静默失准。
 * 而这些判定**本来就在**往迹线写（P2-8 的 `{ok, errorKind}`），返回值把同一份事实带出来即可。
 */
export interface ToolOutcome {
  /** 回灌给模型的文本（即原返回值） */
  text: string;
  ok: boolean;
  errorKind?: TrajectoryErrorKind;
}

/**
 * 这一次工具结果是否计入「写入类连续失败」计数（批次 11-2）。
 *
 * 三道过滤缺一不可：
 *  ① **只认写入类**。`bash_execute` 的非零退出是正常信息 —— `grep` 无匹配返 1、
 *     `tsc --noEmit` 有类型错误返 2、`git diff --exit-code` 有差异返 1。算进来就等于
 *     "正常的提问方式用三次就停机"。
 *  ② **只认系统侧失败**（`write-failed`）。`approval-denied` / `policy-denied` /
 *     `tool-disabled` 是**人的决定或既定策略**，把它们当成"系统坏了"会得出荒谬结论：
 *     用户连点三次拒绝 → 系统判定自身故障 → 停机。
 *  ③ 只读工具的失败一律不计：幂等、无副作用，加进计数只是噪声。
 */
export function isCountableWriteFailure(tool: string, outcome: ToolOutcome): boolean {
  return WRITE_TOOLS.has(tool) && !outcome.ok && outcome.errorKind === 'write-failed';
}

export function toolAllowed(caps: AgentCapabilities, name: string): boolean {
  const tools = caps.allowedTools;
  return !tools || tools.length === 0 || tools.includes(name);
}

export interface HarnessToolRuntime {
  harnessConfig: HarnessConfig;
  signal: AbortSignal;
  setTodos: (todos: TodoItem[]) => void;
}

export async function dispatchTool(
  ctx: AgentContext,
  call: ToolCall,
  caps: AgentCapabilities,
  config: RealAgentConfig,
  trajectory: (kind: string, detail: string, meta?: TrajectoryMeta) => void,
  devMode = false,
  harness?: HarnessToolRuntime,
): Promise<ToolOutcome> {
  const { tool, input } = call;
  const sessionId = ctx.sessionId;
  const allowedDirs = caps.allowedDirs ?? [];
  const start = Date.now();

  // ---- 只读：read_file / list_dir / grep / glob / repo_map
  if (
    tool === 'read_file' ||
    tool === 'list_dir' ||
    tool === 'grep' ||
    tool === 'glob' ||
    tool === 'repo_map'
  ) {
    if (!toolAllowed(caps, tool)) {
      // P2-8：把"工具被禁用"作为**可分类的失败**记入轨迹，否则统计工具失败率时会漏掉这一类
      trajectory('tool', `${tool} 被禁用`, {
        tool,
        ok: false,
        durationMs: 0,
        errorKind: 'tool-disabled',
      });
      return {
        text: disabledTool(ctx, sessionId, caps, tool),
        ok: false,
        errorKind: 'tool-disabled',
      };
    }
    ctx.notify(EVENTS.ToolStarted, { sessionId, tool, input });
    trajectory('tool', `${tool} ${JSON.stringify(input)}`, { tool });
    // 只读工具在**全部**根里搜：用户把几个文件夹开在同一窗口，本意就是让 Agent 都看得到
    const roots = ctx.workspaceRoots?.length ? ctx.workspaceRoots : ctx.workspaceRoot;
    try {
      let output: string;
      if (tool === 'list_dir') {
        const { names } = listDirectory(roots, allowedDirs, String(input.path ?? ''));
        output = names.length ? names.join('\n') : '(空目录)';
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
            ? '(搜索未完成：目录遍历超出预算，无法断言"无匹配文件"，请缩小 path 或缩小通配范围)'
            : '(无匹配文件)';
      } else if (tool === 'repo_map') {
        const subpath =
          typeof input.path === 'string' && input.path.trim() ? input.path.trim() : undefined;
        const maxChars = typeof input.maxChars === 'number' ? input.maxChars : undefined;
        const rootList = Array.isArray(roots) ? roots : [roots];
        const snap = ctx.queryRepoMap
          ? await ctx.queryRepoMap(subpath, maxChars)
          : await new RepoMapIndex(rootList).build({ subpath, maxChars, allowedDirs });
        output = snap?.section ?? '(该路径下未找到可索引的源码文件)';
      } else if (tool === 'read_file') {
        // P0-1：脏文档优先——命中编辑器未保存缓冲区就返回缓冲区内容，未命中回落磁盘。
        // 若这里读磁盘而模型上下文里是缓冲区，模型会基于"它以为的最新内容"推理、却拿到旧内容。
        // 行号精读（startLine/endLine）同样建立在「有效内容」之上：先取覆盖层优先的文本再切片，
        // 否则 dirty 时 grep 定位到的行号会指向磁盘上的过期内容。
        const target = String(input.path ?? '');
        const startLine = typeof input.startLine === 'number' ? input.startLine : undefined;
        const endLine = typeof input.endLine === 'number' ? input.endLine : undefined;
        const wantRange = startLine !== undefined || endLine !== undefined;
        const content = await ctx.readFile(
          target,
          wantRange ? MAX_RANGE_FILE_BYTES : (config.maxReadBytes ?? 64 * 1024),
        );
        if (content === undefined) throw new Error('无法读取：路径越界或文件不存在');
        output = wantRange
          ? formatFileRange(target, sliceLines(content.split('\n'), { startLine, endLine }))
          : content;
        if (ctx.isDirty?.(target)) output += '\n\n（注：以上为该文件在编辑器中的未保存内容）';
      } else {
        // 外层条件已限定为五种只读工具之一，正常不可达；保留以满足穷尽性检查。
        throw new Error(`未知只读工具：${tool}`);
      }
      ctx.notify(EVENTS.ToolExecuted, {
        sessionId,
        tool,
        ok: true,
        output,
        durationMs: Date.now() - start,
      });
      trajectory('tool', `${tool} 完成`, { tool, ok: true, durationMs: Date.now() - start });
      return { text: output, ok: true };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      ctx.notify(EVENTS.ToolExecuted, {
        sessionId,
        tool,
        ok: false,
        output: msg,
        durationMs: Date.now() - start,
      });
      trajectory('tool', `${tool} 失败：${msg}`, {
        tool,
        ok: false,
        durationMs: Date.now() - start,
        errorKind: 'exec-failed',
      });
      // 只读工具的失败**不进**写入失败计数：幂等、无副作用，计入只是噪声（见 isCountableWriteFailure）
      return { text: `${tool} 失败：${msg}`, ok: false, errorKind: 'exec-failed' };
    }
  }

  // ---- 修改：write_file / apply_patch（经 Diff 审查）
  if (tool === 'write_file' || tool === 'apply_patch') {
    if (!toolAllowed(caps, tool)) {
      // P2-8：把"工具被禁用"作为**可分类的失败**记入轨迹，否则统计工具失败率时会漏掉这一类
      trajectory('tool', `${tool} 被禁用`, {
        tool,
        ok: false,
        durationMs: 0,
        errorKind: 'tool-disabled',
      });
      return {
        text: disabledTool(ctx, sessionId, caps, tool),
        ok: false,
        errorKind: 'tool-disabled',
      };
    }
    // 批次 11-2 修正 A：写入分支此前**既没有** tool.started / tool.executed，**也没有** 带
    // ok/errorKind 的工具迹线 —— 结果是写入类工具的真失败在面板与迹线里双双不可见，只剩一行
    // error 事件。这里补到与只读分支对等；否则计数虽能靠返回值算出来，却与迹线对不上，
    // "迹线里能看到失败类别与计数"这条验收无法成立。
    ctx.notify(EVENTS.ToolStarted, { sessionId, tool, input });
    trajectory('tool', `${tool} ${JSON.stringify(input)}`, { tool });
    const target = String(input.path ?? '');
    let newContent: string;
    try {
      // 写入同样覆盖全部根：否则第二个文件夹里的文件只能读不能改，工具会莫名其妙失败
      const roots = ctx.workspaceRoots?.length ? ctx.workspaceRoots : ctx.workspaceRoot;
      const resolved = resolveTarget(roots, allowedDirs, target);
      // P0-1：基准内容取「编辑器未保存缓冲区优先」——与模型在上下文里看到的内容同源，
      // 否则 diff 的 old 侧会是过期磁盘内容，用户看到的对比就是错的。
      const oldContent = await ctx.readFile(resolved);
      if (tool === 'write_file') {
        newContent = String(input.content ?? '');
      } else {
        const norm = normalizePatchEdits(input);
        if (!norm.ok) throw new Error(norm.error);
        const patchRes = applyMultiPatch(oldContent ?? '', norm.edits);
        if (!patchRes.ok) {
          const detail = patchRes.closestSnippet
            ? `${patchRes.error}\n最接近上下文（第 ${patchRes.closestLine ?? '?'} 行附近）：\n${patchRes.closestSnippet}`
            : patchRes.error;
          throw new Error(detail);
        }
        newContent = patchRes.content;
      }

      const relForProtect = path.relative(ctx.workspaceRoot, resolved).replace(/\\/g, '/');
      const protectedHit =
        !!harness?.harnessConfig.protectedPaths?.length &&
        isProtectedPath(relForProtect, harness.harnessConfig.protectedPaths);
      const patchId = `patch_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
      const patchPayload: EventFilePatchPending = {
        sessionId,
        patchId,
        path: resolved,
        oldContent,
        newContent,
        description:
          `${protectedHit ? '[受保护路径] ' : ''}Agent 提议` +
          `${tool === 'write_file' ? '写入' : '修改'} ${path.basename(resolved)}`,
      };
      ctx.notify(EVENTS.FilePatchPending, patchPayload);
      trajectory('patch', `file.patch.pending ${resolved}`, {
        tool,
        durationMs: Date.now() - start,
      });

      const accepted = await ctx.waitForUser('patch', patchPayload);
      trajectory('patch', `file.patch.respond ${accepted ? 'accept' : 'reject'}`, {
        tool,
        ok: accepted,
        durationMs: Date.now() - start,
        errorKind: accepted ? undefined : 'approval-denied',
      });

      // P0-1 / P0-2 / P2 统一落地裁决（脏文档走编辑器、普通文件走乐观锁）
      const result = accepted
        ? applyPatchDecision(makePatchEnv(ctx), {
            patchId,
            resolvedPath: resolved,
            oldContent,
            newContent,
          })
        : { applied: false, appliedInEditor: false };
      ctx.notify(EVENTS.FilePatchResult, {
        sessionId,
        patchId,
        accepted,
        applied: result.applied,
        error: result.error,
        appliedInEditor: result.appliedInEditor || undefined,
      });

      if (!accepted) {
        // 用户拒绝写入：**不算系统故障**（isCountableWriteFailure 的第 ② 条）。
        // 把它计进"连续失败"会得出荒谬结论：用户连点三次拒绝 → 系统判定自身故障 → 停机。
        const rejected = `用户拒绝了修改 ${resolved}`;
        ctx.notify(EVENTS.ToolExecuted, {
          sessionId,
          tool,
          ok: false,
          output: rejected,
          durationMs: Date.now() - start,
        });
        trajectory('tool', `${tool} 用户拒绝`, {
          tool,
          ok: false,
          durationMs: Date.now() - start,
          errorKind: 'approval-denied',
        });
        return { text: rejected, ok: false, errorKind: 'approval-denied' };
      }

      // 两条通路都算成功：真落盘（applied）与"已应用到编辑器未保存缓冲区"（appliedInEditor）——
      // 后者改动确实发生了，只是等用户保存，不该记成失败。
      const written = result.applied || result.appliedInEditor;
      const outcomeText = describePatchOutcome(result, resolved);
      ctx.notify(EVENTS.ToolExecuted, {
        sessionId,
        tool,
        ok: written,
        output: outcomeText,
        durationMs: Date.now() - start,
      });
      if (written) {
        trajectory('tool', `${tool} 完成`, { tool, ok: true, durationMs: Date.now() - start });
        return { text: outcomeText, ok: true };
      }
      // 应用失败（乐观锁冲突 / 脏文档保护跳过 / IO）—— 系统侧失败，计入连续失败
      trajectory('tool', outcomeText, {
        tool,
        ok: false,
        durationMs: Date.now() - start,
        errorKind: 'write-failed',
      });
      return { text: outcomeText, ok: false, errorKind: 'write-failed' };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      ctx.notify(EVENTS.Error, { sessionId, code: (e as { code?: number }).code, message: msg });
      // catch 覆盖的是路径越界 / apply_patch 的 search 未命中 / 原文件读不到 ——
      // 都属系统侧失败（模型可以换个写法修好，但连续撞同一堵墙就该停）。
      ctx.notify(EVENTS.ToolExecuted, {
        sessionId,
        tool,
        ok: false,
        output: msg,
        durationMs: Date.now() - start,
      });
      trajectory('tool', `${tool} 失败：${msg}`, {
        tool,
        ok: false,
        durationMs: Date.now() - start,
        errorKind: 'write-failed',
      });
      return { text: `${tool} 失败：${msg}`, ok: false, errorKind: 'write-failed' };
    }
  }

  // ---- 长期记忆：remember（写入前必须由用户确认）
  //
  // 为什么不自动落盘：记忆会长期影响之后每一场会话，而模型判断"什么值得记"经常是错的
  // （把一次性的任务要求当成长期约定）。让用户点头的成本只有一次点击，收益是
  // "记忆里没有一条是我不认识的东西"。
  if (tool === 'remember') {
    if (!toolAllowed(caps, 'remember')) {
      trajectory('tool', 'remember 被禁用', {
        tool,
        ok: false,
        durationMs: 0,
        errorKind: 'tool-disabled',
      });
      return {
        text: disabledTool(ctx, sessionId, caps, 'remember'),
        ok: false,
        errorKind: 'tool-disabled',
      };
    }
    if (!ctx.saveMemory) {
      // 工具清单里本来就不会出现它（见 toolDefinitions），这里是协议直连伪造调用的兜底
      return { text: '当前会话不提供长期记忆，未写入。', ok: false, errorKind: 'tool-disabled' };
    }
    const text = String(input.text ?? '');
    ctx.notify(EVENTS.ToolStarted, { sessionId, tool, input });
    trajectory('tool', `remember ${JSON.stringify({ text })}`, { tool });

    const memoryApprovalId = `approval_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const memoryApproval: EventApprovalRequest = {
      sessionId,
      approvalId: memoryApprovalId,
      tool: 'remember',
      input: { text },
      risk: 'low',
      reason:
        '模型希望把这条内容记入长期记忆：确认后它会写进 .codehelm/memory.json，之后每场会话开始都带上。',
      // 刻意不给 trustKind：记忆没有"同类不再问"的粒度，每一条都必须单独看过
    };
    ctx.notify(EVENTS.ApprovalRequest, memoryApproval);
    trajectory('approval', 'approval.request remember', { tool });

    const memoryApproved = await ctx.waitForUser('approval', memoryApproval);
    trajectory('approval', `approval.respond ${memoryApproved ? 'approved' : 'rejected'}`, {
      tool,
      ok: memoryApproved,
      durationMs: Date.now() - start,
      errorKind: memoryApproved ? undefined : 'approval-denied',
    });
    if (!memoryApproved) {
      const rejected = '用户没有同意记住这条内容，未写入。';
      ctx.notify(EVENTS.ToolExecuted, {
        sessionId,
        tool,
        ok: false,
        output: rejected,
        durationMs: Date.now() - start,
      });
      return {
        text: rejected + '不要把同一条内容再提一次。',
        ok: false,
        errorKind: 'approval-denied',
      };
    }

    const saved = ctx.saveMemory(text);
    ctx.notify(EVENTS.ToolExecuted, {
      sessionId,
      tool,
      ok: saved.ok,
      output: saved.message,
      durationMs: Date.now() - start,
    });
    trajectory('tool', `remember ${saved.ok ? '已写入' : '未写入'}：${saved.message}`, {
      tool,
      ok: saved.ok,
      durationMs: Date.now() - start,
      errorKind: saved.ok ? undefined : 'write-failed',
    });
    // remember 不在 WRITE_TOOLS 里：它不参与「写入类连续失败」计数，
    // 重复 / 满了都不是"环境坏了"，停机没有意义。
    return { text: saved.message, ok: saved.ok, errorKind: saved.ok ? undefined : 'write-failed' };
  }

  // ---- 高危命令：bash_execute（审批 + 策略门控）
  if (tool === 'bash_execute' || tool === 'bash' || tool === 'run_command') {
    if (!toolAllowed(caps, 'bash_execute')) {
      trajectory('tool', 'bash_execute 被禁用', {
        tool: 'bash_execute',
        ok: false,
        durationMs: 0,
        errorKind: 'tool-disabled',
      });
      return {
        text: disabledTool(ctx, sessionId, caps, 'bash_execute'),
        ok: false,
        errorKind: 'tool-disabled',
      };
    }
    const command = String(input.command ?? '');
    ctx.notify(EVENTS.ToolStarted, { sessionId, tool: 'bash_execute', input });
    trajectory('tool', `bash_execute ${JSON.stringify(input)}`, { tool: 'bash_execute' });

    const decision = evaluateCommandPolicy(command, config.commandPolicy ?? {});
    if (!decision.allowed) {
      ctx.notify(EVENTS.ToolExecuted, {
        sessionId,
        tool: 'bash_execute',
        ok: false,
        output: `命令被策略拒绝：${decision.reason}`,
        durationMs: Date.now() - start,
      });
      trajectory('tool', `bash_execute 策略拒绝：${decision.reason}`, {
        tool: 'bash_execute',
        ok: false,
        durationMs: Date.now() - start,
        errorKind: 'policy-denied',
      });
      return { text: `命令被策略拒绝：${decision.reason}`, ok: false, errorKind: 'policy-denied' };
    }

    // P2-9：风险等级按命令内容分级（删除/破坏 = high；写/网络 = medium；只读 = low）。
    // 分级只影响 UI 呈现强度，**不改变"仍要审批"这一事实** —— 免审批只由信任白名单决定。
    const commandRisk = classifyCommandRisk(command);
    const approvalId = `approval_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const approvalParams: EventApprovalRequest = {
      sessionId,
      approvalId,
      tool: 'bash_execute',
      input: { command },
      risk: commandRisk,
      reason: riskReason(commandRisk, command),
      // 批次 11-4：告诉 UI「记住」到底记住什么。取的是**用户真点下去之后会落盘的那条规则**
      // （server.ts 的 approval.respond 走 TrustStore.add → 同一个 buildRuleForCommand），
      // 所以按钮文案与实际行为同源，不会出现"写着同类不再问、实际只记住一条"。
      trustKind: buildRuleForCommand(command, Date.now()).kind,
      // expiresAt 由 daemon 按 approvalTtlMs 统一盖戳（见 server.ts notify）
    };
    // B1 信任记忆 / v1.1 开发模式：命中免审批条件时直接执行（不发起 approval.request）。
    // 复合命令（&&、;、|、$(...)、重定向…）在 trust.ts#ruleMatches 与 isDevModeAutoApprovable
    // 中均会被严格拒绝，不会借白名单或开发模式夹带其它命令。
    const trustedHit = !!ctx.isTrusted?.(command);
    const devAutoHit = !trustedHit && devMode && isDevModeAutoApprovable(command);
    if (trustedHit || devAutoHit) {
      const run = await runBashWithStream(ctx, config, command);
      ctx.notify(EVENTS.ToolExecuted, {
        sessionId,
        tool: 'bash_execute',
        ok: run.ok,
        output: run.output,
        durationMs: run.durationMs,
        trusted: true,
      });
      const reasonTag = trustedHit ? '命中信任规则，免审批' : '开发模式自动放行（只读/验证命令）';
      trajectory('tool', `bash_execute ${reasonTag}（${run.ok ? 'ok' : '失败'}）`, {
        tool: 'bash_execute',
        ok: run.ok,
        durationMs: run.durationMs,
        errorKind: run.ok ? undefined : 'exec-failed',
      });
      // bash 的成败**不进**写入失败计数（非零退出是正常信息，见 isCountableWriteFailure）
      return { text: run.output, ok: run.ok, errorKind: run.ok ? undefined : 'exec-failed' };
    }
    ctx.notify(EVENTS.ApprovalRequest, approvalParams);
    trajectory('approval', 'approval.request bash_execute', { tool: 'bash_execute' });

    const approved = await ctx.waitForUser('approval', approvalParams);
    trajectory('approval', `approval.respond ${approved ? 'approved' : 'rejected'}`, {
      tool: 'bash_execute',
      ok: approved,
      durationMs: Date.now() - start,
      errorKind: approved ? undefined : 'approval-denied',
    });
    if (!approved) {
      ctx.notify(EVENTS.ToolExecuted, {
        sessionId,
        tool: 'bash_execute',
        ok: false,
        output: '已取消：用户拒绝了该命令。',
        durationMs: Date.now() - start,
      });
      return { text: '已取消：用户拒绝了该命令。', ok: false, errorKind: 'approval-denied' };
    }

    const run = await runBashWithStream(ctx, config, command);
    ctx.notify(EVENTS.ToolExecuted, {
      sessionId,
      tool: 'bash_execute',
      ok: run.ok,
      output: run.output,
      durationMs: run.durationMs,
    });
    trajectory('tool', 'bash_execute 完成', {
      tool: 'bash_execute',
      ok: run.ok,
      durationMs: run.durationMs,
      errorKind: run.ok ? undefined : 'exec-failed',
    });
    return { text: run.output, ok: run.ok, errorKind: run.ok ? undefined : 'exec-failed' };
  }

  // ---- 结构化任务清单：todo_write（无写盘、无需审批）
  if (tool === 'todo_write') {
    if (!toolAllowed(caps, 'todo_write')) {
      trajectory('tool', 'todo_write 被禁用', {
        tool: 'todo_write',
        ok: false,
        durationMs: 0,
        errorKind: 'tool-disabled',
      });
      return {
        text: disabledTool(ctx, sessionId, caps, 'todo_write'),
        ok: false,
        errorKind: 'tool-disabled',
      };
    }
    ctx.notify(EVENTS.ToolStarted, { sessionId, tool: 'todo_write', input });
    const norm = normalizeTodos(input.todos);
    if (!norm.ok) {
      const msg = `todo_write 参数无效：${norm.error}`;
      ctx.notify(EVENTS.ToolExecuted, {
        sessionId,
        tool: 'todo_write',
        ok: false,
        output: msg,
        durationMs: Date.now() - start,
      });
      trajectory('tool', msg, { tool: 'todo_write', ok: false, durationMs: Date.now() - start });
      return { text: msg, ok: false };
    }
    harness?.setTodos(norm.todos);
    ctx.notify(EVENTS.TodoUpdated, { sessionId, todos: norm.todos });
    const prog = summarizeTodoProgress(norm.todos);
    const summaryText = `已更新任务清单（已完成 ${prog.completed}/${prog.total}，进行中 ${prog.inProgress}）`;
    ctx.notify(EVENTS.ToolExecuted, {
      sessionId,
      tool: 'todo_write',
      ok: true,
      output: summaryText,
      durationMs: Date.now() - start,
    });
    trajectory('tool', summaryText, {
      tool: 'todo_write',
      ok: true,
      durationMs: Date.now() - start,
    });
    return { text: `${summaryText}\n${formatTodosForPrompt(norm.todos)}`, ok: true };
  }

  // ---- 只读调研子代理：spawn_subagent（depth=1 严格只读隔离）
  if (tool === 'spawn_subagent') {
    if (!toolAllowed(caps, 'spawn_subagent')) {
      trajectory('subagent', 'spawn_subagent 被禁用', {
        tool: 'spawn_subagent',
        ok: false,
        durationMs: 0,
        errorKind: 'tool-disabled',
      });
      return {
        text: disabledTool(ctx, sessionId, caps, 'spawn_subagent'),
        ok: false,
        errorKind: 'tool-disabled',
      };
    }
    const task = typeof input.task === 'string' ? input.task.trim() : '';
    const focusPath = typeof input.focusPath === 'string' ? input.focusPath.trim() : undefined;
    const maxSubRounds =
      typeof input.maxRounds === 'number' && Number.isFinite(input.maxRounds)
        ? input.maxRounds
        : undefined;
    if (!task) {
      const msg = 'spawn_subagent 缺少非空的 task 描述';
      ctx.notify(EVENTS.ToolExecuted, {
        sessionId,
        tool: 'spawn_subagent',
        ok: false,
        output: msg,
        durationMs: Date.now() - start,
      });
      return { text: msg, ok: false };
    }
    const subagentId = `sub_${Date.now()}_${Math.floor(Math.random() * 1e5)}`;
    ctx.notify(EVENTS.ToolStarted, { sessionId, tool: 'spawn_subagent', input });
    ctx.notify(EVENTS.SubagentStarted, { sessionId, subagentId, task, focusPath });
    trajectory('subagent', `子代理启动：${task.slice(0, 80)}`, { tool: 'spawn_subagent' });

    const res = await runReadOnlySubagent({
      task,
      focusPath,
      maxRounds: maxSubRounds,
      model: config.model,
      workspaceRoot: ctx.workspaceRoot,
      workspaceRoots: ctx.workspaceRoots ? [...ctx.workspaceRoots] : undefined,
      signal: harness?.signal,
    });
    ctx.notify(EVENTS.SubagentEnded, {
      sessionId,
      subagentId,
      ok: res.ok,
      rounds: res.rounds,
      toolCalls: res.toolCalls,
      durationMs: res.durationMs,
      summary: res.summary.slice(0, 400),
    });
    const outText = res.ok
      ? `[subagent ${subagentId} | ${res.rounds} 轮 · ${res.toolCalls} 次只读调用 · ${res.durationMs}ms]\n${res.summary}`
      : `[subagent ${subagentId} 失败：${res.error || '未知错误'}]\n${res.summary}`;
    ctx.notify(EVENTS.ToolExecuted, {
      sessionId,
      tool: 'spawn_subagent',
      ok: res.ok,
      output: outText,
      durationMs: res.durationMs,
    });
    trajectory(
      'subagent',
      `子代理结束（${res.ok ? 'ok' : '失败'}，${res.rounds} 轮 / ${res.toolCalls} 次只读调用）`,
      {
        tool: 'spawn_subagent',
        ok: res.ok,
        durationMs: res.durationMs,
        errorKind: res.ok ? undefined : 'exec-failed',
      },
    );
    return { text: outText, ok: res.ok, errorKind: res.ok ? undefined : 'exec-failed' };
  }

  // ---- 结构化工程校验：verify_checks（走同一命令策略 + 审批/开发模式门控 + 沙箱）
  if (tool === 'verify_checks') {
    if (!toolAllowed(caps, 'verify_checks') || !toolAllowed(caps, 'bash_execute')) {
      trajectory('verify', 'verify_checks 被禁用', {
        tool: 'verify_checks',
        ok: false,
        durationMs: 0,
        errorKind: 'tool-disabled',
      });
      return {
        text: disabledTool(ctx, sessionId, caps, 'verify_checks'),
        ok: false,
        errorKind: 'tool-disabled',
      };
    }
    ctx.notify(EVENTS.ToolStarted, { sessionId, tool: 'verify_checks', input });
    const detected = detectVerifyCommands(ctx.workspaceRoot, harness?.harnessConfig);
    const requested = Array.isArray(input.checks)
      ? input.checks.filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
      : [];
    const specs = requested.length ? detected.filter((s) => requested.includes(s.name)) : detected;
    if (specs.length === 0) {
      const msg =
        detected.length === 0
          ? '未在 .codehelm/harness.json 或项目配置中探测到可执行的校验命令。'
          : `未找到指定的校验项（可用项：${detected.map((d) => d.name).join('、')}）。`;
      ctx.notify(EVENTS.ToolExecuted, {
        sessionId,
        tool: 'verify_checks',
        ok: false,
        output: msg,
        durationMs: Date.now() - start,
      });
      trajectory('verify', msg, {
        tool: 'verify_checks',
        ok: false,
        durationMs: Date.now() - start,
      });
      return { text: msg, ok: false };
    }

    const results: VerifyCheckResult[] = [];
    for (const spec of specs) {
      if (ctx.isCanceled()) break;
      const decision = evaluateCommandPolicy(spec.command, config.commandPolicy ?? {});
      if (!decision.allowed) {
        results.push({
          name: spec.name,
          command: spec.command,
          ok: false,
          exitCode: -1,
          durationMs: 0,
          output: `命令被策略拒绝：${decision.reason}`,
        });
        continue;
      }
      const trustedHit = !!ctx.isTrusted?.(spec.command);
      const devAutoHit = !trustedHit && devMode && isDevModeAutoApprovable(spec.command);
      if (!trustedHit && !devAutoHit) {
        const commandRisk = classifyCommandRisk(spec.command);
        const approvalId = `approval_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
        const approvalParams: EventApprovalRequest = {
          sessionId,
          approvalId,
          tool: 'bash_execute',
          input: { command: spec.command },
          risk: commandRisk,
          reason: `[verify:${spec.name}] ${riskReason(commandRisk, spec.command)}`,
          trustKind: buildRuleForCommand(spec.command, Date.now()).kind,
        };
        ctx.notify(EVENTS.ApprovalRequest, approvalParams);
        const approved = await ctx.waitForUser('approval', approvalParams);
        if (!approved) {
          results.push({
            name: spec.name,
            command: spec.command,
            ok: false,
            exitCode: -1,
            durationMs: 0,
            output: '已取消：用户拒绝了该校验命令。',
          });
          continue;
        }
      }
      const run = await runBashWithStream(ctx, config, spec.command);
      results.push({
        name: spec.name,
        command: spec.command,
        ok: run.ok,
        exitCode: run.ok ? 0 : 1,
        durationMs: run.durationMs,
        output: run.output,
      });
    }

    const allOk = results.length > 0 && results.every((r) => r.ok);
    const digest = formatVerifyDigest(results);
    const totalMs = Date.now() - start;
    ctx.notify(EVENTS.ToolExecuted, {
      sessionId,
      tool: 'verify_checks',
      ok: allOk,
      output: digest,
      durationMs: totalMs,
    });
    const passedCount = results.filter((r) => r.ok).length;
    trajectory(
      'verify',
      `工程校验完成：${passedCount}/${results.length} 通过（${specs.map((s) => s.name).join(', ')}）`,
      {
        tool: 'verify_checks',
        ok: allOk,
        durationMs: totalMs,
        errorKind: allOk ? undefined : 'exec-failed',
      },
    );
    return { text: digest, ok: allOk, errorKind: allOk ? undefined : 'exec-failed' };
  }

  // ---- Spec 007：服务化扩展槽注册的自定义工具
  const customSlot = config.serviceRegistry?.getTool(tool);
  if (customSlot) {
    if (!toolAllowed(caps, tool)) {
      trajectory('tool', `${tool} 被禁用`, {
        tool,
        ok: false,
        durationMs: 0,
        errorKind: 'tool-disabled',
      });
      return {
        text: disabledTool(ctx, sessionId, caps, tool),
        ok: false,
        errorKind: 'tool-disabled',
      };
    }
    ctx.notify(EVENTS.ToolStarted, { sessionId, tool, input });
    try {
      const res = await customSlot.handler(input);
      const durationMs = Date.now() - start;
      ctx.notify(EVENTS.ToolExecuted, {
        sessionId,
        tool,
        ok: res.ok,
        output: res.text,
        durationMs,
      });
      trajectory('tool', `${tool}（扩展槽，${res.ok ? 'ok' : '失败'}）`, {
        tool,
        ok: res.ok,
        durationMs,
      });
      return { text: res.text, ok: res.ok };
    } catch (err) {
      const msg = `扩展工具 ${tool} 异常：${err instanceof Error ? err.message : String(err)}`;
      const durationMs = Date.now() - start;
      ctx.notify(EVENTS.ToolExecuted, { sessionId, tool, ok: false, output: msg, durationMs });
      trajectory('tool', msg, { tool, ok: false, durationMs, errorKind: 'exec-failed' });
      return { text: msg, ok: false, errorKind: 'exec-failed' };
    }
  }

  // 未知工具
  ctx.notify(EVENTS.ToolExecuted, {
    sessionId,
    tool,
    ok: false,
    output: `未知工具：${tool}`,
    durationMs: 0,
  });
  return { text: `未知工具：${tool}`, ok: false, errorKind: 'internal' };
}

const STREAM_FLUSH_MS = 120;
const MAX_STREAM_CHUNK_CHARS = 2048;

/** 执行命令并通过 120ms 节流推送脱敏的 `tool.output.delta` 流式增量。 */
export async function runBashWithStream(
  ctx: AgentContext,
  config: RealAgentConfig,
  command: string,
) {
  let bufStdout = '';
  let bufStderr = '';
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  const ac = new AbortController();
  const unsub = ctx.onCancel?.(() => ac.abort());

  const emit = (stream: 'stdout' | 'stderr', raw: string) => {
    if (!raw) return;
    for (let i = 0; i < raw.length; i += MAX_STREAM_CHUNK_CHARS) {
      const piece = redactSecrets(raw.slice(i, i + MAX_STREAM_CHUNK_CHARS));
      if (piece) {
        ctx.notify(EVENTS.ToolOutputDelta, {
          sessionId: ctx.sessionId,
          tool: 'bash_execute',
          stream,
          delta: piece,
        });
      }
    }
  };

  const flush = () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    const out = bufStdout;
    const err = bufStderr;
    bufStdout = '';
    bufStderr = '';
    if (out) emit('stdout', out);
    if (err) emit('stderr', err);
  };

  try {
    if (ctx.isCanceled()) ac.abort();
    return await executeCommand(command, ctx.workspaceRoot, {
      timeoutMs: 30_000,
      runner: config.commandRunner,
      sandbox: config.sandbox,
      signal: ac.signal,
      onOutput: (stream, chunk) => {
        if (stream === 'stderr') bufStderr += chunk;
        else bufStdout += chunk;
        if (!flushTimer) {
          flushTimer = setTimeout(flush, STREAM_FLUSH_MS);
        }
      },
    });
  } finally {
    unsub?.();
    flush();
  }
}

export function formatFileRange(filePath: string, r: FileRangeResult): string {
  return `（${filePath} 共 ${r.totalLines} 行，显示第 ${r.startLine}-${r.endLine} 行）\n${r.content}`;
}

export function formatGrepResult(res: GrepResult): string {
  if (res.matches.length === 0) {
    // 遍历被预算截断时，"无匹配"不是一个可以下的结论 —— 必须说清是"没搜完"，
    // 否则模型会把"搜索被截断"读成"代码里没有这个符号"，接着反复换模式重试。
    if (res.walkExhausted) {
      return '(搜索未完成：目录遍历超出预算，无法断言"无匹配"，请缩小 path 或加 include 过滤)';
    }
    // 把正则语义写进返回值：早期实现只做字面量匹配，模型常因 `a|b|c` 无结果而误判
    // "代码里没有这个符号"，接着连续换模式重试（一轮能连错五次）。这句提示直接掐掉那串重试。
    return '(无匹配：pattern 按正则解析，可用 | 做多选一，或先用 glob 确认文件是否存在)';
  }
  const lines = res.matches.map((m) => `${m.file}:${m.line}: ${m.text}`);
  if (res.walkExhausted) {
    lines.push('…（结果不完整：目录遍历超出预算，请缩小 path 或加 include 过滤）');
  } else if (res.truncated) {
    lines.push('…（匹配过多已截断）');
  }
  return lines.join('\n');
}

export function disabledTool(
  ctx: AgentContext,
  sessionId: string,
  caps: AgentCapabilities,
  tool: string,
): string {
  const msg = `工具 ${tool} 被禁用：capabilities.allowedTools 未包含 ${tool}。`;
  ctx.notify(EVENTS.ToolStarted, { sessionId, tool, input: {} });
  ctx.notify(EVENTS.ToolExecuted, { sessionId, tool, ok: false, output: msg, durationMs: 0 });
  return msg;
}

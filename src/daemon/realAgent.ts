/**
 * 真实 Agent 循环（P3.2）。
 *
 * 与 runFakeAgent 实现完全相同的 AgentContext 契约，因此 server 侧只需换一行调用。
 * 行为：模型流式推理/回答（reasoning.delta / message.delta）→ 解析工具调用 →
 * 分派真实工具（路径护栏 + 审批门控）→ 回灌工具结果 → 继续，直至不再调用工具或取消。
 */
import {
  Attachment,
  CompactionMode,
  DEFAULT_COMPACTION_MODE,
  DEFAULT_MAX_CONTEXT_TOKENS,
  DEFAULT_MAX_SESSION_TOKENS,
  DEFAULT_MAX_TOOL_CALLS_PER_ROUND,
  DEFAULT_MAX_TOOL_ROUNDS,
  DEFAULT_MAX_WRITE_FAILURES,
  DEFAULT_PLAN_MAX_ROUNDS,
  EVENTS,
  ERROR_CODES,
  EventPlanRequest,
  SessionSendParams,
  TrajectoryMeta,
} from '../../shared/protocol';
import { sanitizeImageAttachments } from '../../shared/imageAttachment';
import { AgentCapabilities, AgentContext } from './agent';
import {
  carryCompactionSummary,
  compactMessagesDeterministic,
  compactMessagesWithBudget,
  CONTEXT_TRIM_NOTICE_PREFIX,
  estimateMessageTokens,
  estimateTokens,
  IMAGE_TOKEN_ESTIMATE,
} from './contextCompaction';
import {
  ChatCompletionResult,
  ChatContentPart,
  ChatMessage,
  ChatModel,
  contentToText,
  ModelUsage,
  StreamChunk,
  ToolDefinition,
} from './model';
import { loadHarnessConfig, loadHarnessContextSection, type HarnessConfig } from './harnessConfig';
import { formatTodosForPrompt, type TodoItem } from './todoState';
import {
  createToolCallFenceFilter,
  parseToolCalls,
  ToolCall,
  ToolCallFenceFilter,
} from './toolcall';
import {
  PLAN_COLLAPSE_INSTRUCTION,
  PLAN_SYSTEM_APPENDIX,
  planApprovedInstruction,
} from './planMode';
import {
  dispatchTool,
  HarnessToolRuntime,
  isCountableWriteFailure,
  type RealAgentConfig,
} from './toolDispatcher';
import {
  READONLY_TOOL_DEFINITIONS,
  REMEMBER_TOOL,
  SYSTEM_PROMPT,
  TOOL_DEFINITIONS,
  WRITE_TOOLS,
} from './toolSchemas';

export type { RealAgentConfig };

/**
 * 无 `ctx.nextStep` 时的兜底计数器（测试里构造的裸 context 才会走到）。
 *
 * 生产路径下步号一律由**会话**提供：模块级全局计数在多会话并发时会互相穿插，
 * 而 PROTOCOL 把 `step` 定义为"会话内单调递增" —— 表现就是 UI 的执行迹线跳号（P1-8）。
 */
let fallbackStepCounter = 0;

/** 计划阶段的结局。`ok:false` 时调用方据此收尾（已自行播报原因的不重复播报）。 */
type PlanPhaseOutcome =
  { ok: true; plan: string } | { ok: false; reason: 'canceled' | 'error' | 'empty' };

export async function runRealAgent(
  ctx: AgentContext,
  params: SessionSendParams,
  config: RealAgentConfig,
): Promise<void> {
  const { prompt, attachments = [] } = params;
  const loadedHarness = loadHarnessConfig(ctx.workspaceRoot);
  const harnessConfig: HarnessConfig = loadedHarness.config;
  // 缺省值取自协议里的单一来源（此前这里硬写 8，与 shared/protocol 各存一份，属同类漂移隐患）
  const maxRounds = config.maxToolRounds ?? harnessConfig.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS;
  const abort = new AbortController();
  const caps: AgentCapabilities = ctx.capabilities ?? {};
  let currentTodos: TodoItem[] = [];
  const TODO_BLOCK_MARKER = '\n\n<!-- codehelm:todo -->\n';
  // P0-3：订阅会话取消，在途模型请求可被立即中断（不必等 onChunk 才察觉取消）
  const unsubscribeCancel = ctx.onCancel?.(() => abort.abort());
  const trajectory = (kind: string, detail: string, meta?: TrajectoryMeta) =>
    ctx.notify(EVENTS.Trajectory, {
      sessionId: ctx.sessionId,
      // 步号优先取**会话**计数（会话内单调递增）；只有裸 context 才回落到进程内兜底
      step: ctx.nextStep?.() ?? ++fallbackStepCounter,
      kind,
      detail,
      ts: Date.now(),
      // P2-8：结构化字段（tool / ok / durationMs / errorKind / tokens）随记录一起下发；
      // undefined 字段在 JSON 序列化时消失，因此不带 meta 的调用点行为与之前完全一致。
      ...meta,
    });

  /**
   * 本场会话**累计**消耗的估算 token（含每轮重复发送的历史）。
   *
   * 单次请求预算（`maxContextTokens`）只管"这一包多大"，决定不了"一场花多少"：
   * 每轮都要把历史重发一遍，8 轮就可能累计到几倍于单次预算的量。这里只做累加，
   * 闸门判定放在主循环每轮开头（见 `haltedByTokenBudget`）。
   */
  let sessionTokens = 0;

  /**
   * P2-8：把一轮模型调用的 token 用量记入轨迹，供"单会话成本"聚合。
   *
   * 优先采用上游模型返回的结构化 `usage`（`estimated: false`，含缓存命中数）；
   * 未返回时回退本地宽字符估算（`estimated: true`），保持向后兼容与口径诚实。
   */
  const recordModelUsage = (
    sent: ChatMessage[],
    out: { content?: string; reasoning?: string; usage?: ModelUsage },
  ): void => {
    const u = out.usage;
    const exact =
      !!u &&
      typeof u.totalTokens === 'number' &&
      Number.isFinite(u.totalTokens) &&
      u.totalTokens >= 0;
    const prompt = exact ? u.promptTokens : estimateMessageTokens(sent);
    const completion = exact
      ? u.completionTokens
      : estimateTokens(out.content ?? '') + estimateTokens(out.reasoning ?? '');
    const total = exact ? u.totalTokens : prompt + completion;
    const cached =
      exact && typeof u.cachedTokens === 'number' && u.cachedTokens > 0
        ? u.cachedTokens
        : undefined;
    // 累加放在这里而不是调用点：三个调用点（主循环 / 计划阶段 / 收束）共用一条口径，
    // 少算任何一处都会让累计闸门比实际更松。
    sessionTokens += total;
    const prefix = exact ? '' : '约 ';
    const cacheNote = cached ? `，缓存命中 ${cached}` : '';
    trajectory(
      'system',
      `model 调用（${prefix}${total} token${cacheNote}，累计${prefix}${sessionTokens}）`,
      {
        tokens: {
          prompt,
          completion,
          total,
          ...(cached !== undefined ? { cached } : {}),
          estimated: !exact,
        },
      },
    );
  };

  // 图片附件的**最后一道**校验。daemon 是安全边界，不采信"上游已经校验过" —— 协议允许
  // 任意客户端接入（examples/python-daemon 就是活证据），凡是要发给模型的内容必须在真正
  // 使用它的那一刻再验一次。不合规就**整条消息明确拒绝**，不静默丢掉那一张：这类消息里的
  // 图片往往就是提问本身，少发一张会让模型对着不存在的图作答、用户拿到一段看似正常的胡话。
  const imageCheck = sanitizeImageAttachments(attachments.filter((a) => a.kind === 'image'));
  if (!imageCheck.ok) {
    ctx.notify(EVENTS.Error, {
      sessionId: ctx.sessionId,
      code: ERROR_CODES.InvalidParams,
      message: `图片附件被拒绝：${imageCheck.reason}`,
    });
    ctx.notify(EVENTS.MessageDelta, {
      sessionId: ctx.sessionId,
      delta: `\n\n> ⚠️ ${imageCheck.reason}\n\n`,
    });
    ctx.notify(EVENTS.SessionEnded, { sessionId: ctx.sessionId, reason: 'error' });
    trajectory('system', `session 结束：error（图片附件被拒：${imageCheck.reason}）`);
    unsubscribeCancel?.();
    return;
  }
  // 用校验后的图片替换原附件（体积换成实测值、非法字段被剔除），非图片附件保持原样与原顺序
  const safeImages = [...imageCheck.images];
  const safeAttachments: Attachment[] = attachments.map((a) =>
    a.kind === 'image' ? (safeImages.shift() as Attachment) : a,
  );

  const title = ctx.isCanceled()
    ? prompt.slice(0, TITLE_MAX)
    : await generateTitle(config.model, prompt);
  ctx.notify(EVENTS.SessionStarted, { sessionId: ctx.sessionId, title });
  trajectory('system', `session 开始（real agent）：${prompt.slice(0, 80)}`);

  /**
   * 项目规范（`AGENTS.md` / `.codehelm/rules.md`）与长期记忆段落。
   *
   * 均拼在**系统提示词尾部**而不是作为独立消息：`messages[0]` 永不被裁剪，且不破坏
   * Anthropic 侧的 `[2]=assistant` 结构守卫。两者均为空时 `baseSystem === SYSTEM_PROMPT`。
   */
  const projectRules = ctx.getProjectRulesSection?.();
  const attachmentPaths = safeAttachments
    .map((a) => ('path' in a && typeof a.path === 'string' ? a.path : ''))
    .filter(Boolean);
  let repoMap;
  try {
    repoMap = await ctx.getRepoMapSection?.(prompt, attachmentPaths);
  } catch (err) {
    trajectory(
      'system',
      `代码库索引构建失败（已跳过）：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const memorySection = ctx.getMemorySection?.() ?? '';
  const harnessContextSection = harnessConfig.contextFiles?.length
    ? loadHarnessContextSection(ctx.workspaceRoot, harnessConfig.contextFiles)
    : '';
  const registryContext = config.serviceRegistry
    ? await config.serviceRegistry.collectContext(8000)
    : undefined;
  const systemParts = [SYSTEM_PROMPT];
  if (projectRules?.section) systemParts.push(projectRules.section);
  if (harnessContextSection) systemParts.push(harnessContextSection);
  if (registryContext?.section) systemParts.push(registryContext.section);
  if (repoMap?.section) systemParts.push(repoMap.section);
  if (memorySection) systemParts.push(memorySection);
  const baseSystem = systemParts.join('\n\n');

  const messages: ChatMessage[] = buildMessages(prompt, safeAttachments, baseSystem);

  /**
   * 本场会话的工具清单。
   *
   * `remember` 只在确实提供记忆层时才出现：没有落盘实现却给出工具定义，
   * 模型会反复尝试一件做不到的事，用户看到的是"它老想记点什么，但什么也没发生"。
   */
  const extraSlotTools = config.serviceRegistry
    ? config.serviceRegistry.listTools().map((s) => s.definition)
    : [];
  const toolDefinitions = [
    ...TOOL_DEFINITIONS,
    ...(typeof ctx.saveMemory === 'function' ? [REMEMBER_TOOL] : []),
    ...extraSlotTools,
  ];

  if (projectRules?.section) {
    trajectory(
      'system',
      `项目规范：已自动加载 ${projectRules.sources.join('、')}（${projectRules.chars} 字）`,
    );
  }
  if (repoMap?.section) {
    trajectory(
      'system',
      `代码库索引：已注入 ${repoMap.shownFiles}/${repoMap.totalIndexed} 个文件` +
        `（${repoMap.chars} 字，缓存命中 ${repoMap.cacheHits}，重解析 ${repoMap.reparsed}，耗时 ${repoMap.durationMs}ms）`,
    );
  }
  if (loadedHarness.source) {
    trajectory('system', `Harness 配置：已加载 ${loadedHarness.source}`);
  }
  for (const w of loadedHarness.warnings) {
    trajectory('system', `Harness 配置警告：${w}`);
  }
  if (memorySection) {
    // 记忆会静默影响每一句回答，迹线是唯一能事后回答"它当时为什么这么写"的地方
    const count = memorySection.split('\n').filter((line) => line.startsWith('- ')).length;
    trajectory('system', `长期记忆：已注入 ${count} 条（见系统提示词末尾）`);
  }
  const maxContextTokens = config.maxContextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS;
  const compactionMode: CompactionMode =
    config.compactionMode ?? harnessConfig.compactionMode ?? DEFAULT_COMPACTION_MODE;
  // 批次 11-2：写入类工具连续失败阈值。钳到 >=1 —— 配成 0 或负数等于"第一次失败前就停"，
  // 那不是用户想要的语义（想要"一次都不许失败"应该配 1）。
  const maxWriteFailures = Math.max(1, config.maxWriteFailures ?? DEFAULT_MAX_WRITE_FAILURES);
  /**
   * 单轮工具调用的执行上限（宿主侧硬约束）。钳到 >= 1：配成 0 等于"一个工具都不许用"，
   * 那是误配而不是意图 —— 想要"只用一轮"应该调 `maxToolRounds`。
   */
  const maxToolCallsPerRound = Math.max(
    1,
    config.maxToolCallsPerRound ?? DEFAULT_MAX_TOOL_CALLS_PER_ROUND,
  );
  /**
   * 整场会话的累计 token 预算。`<= 0` 是**显式的关闭意图**，转成"永不触发的上限"而不是
   * 在主循环里再加一个开关分支 —— 少一个条件就少一处写反的机会。
   */
  const configuredSessionTokens =
    config.maxSessionTokens ?? harnessConfig.maxSessionTokens ?? DEFAULT_MAX_SESSION_TOKENS;
  const maxSessionTokens =
    configuredSessionTokens > 0 ? configuredSessionTokens : Number.POSITIVE_INFINITY;

  /**
   * 展示层围栏过滤器（见下方 streamChunk 的说明）。
   *
   * 只影响**推给面板的增量**，不影响回灌给模型的 `content`；`null` = 不过滤
   * （收束请求不提供工具，此时正文里的围栏是内容而非调用）。
   */
  let fenceFilter: ToolCallFenceFilter | null = null;

  /**
   * 推理轨迹字符上限：只往轨迹抽屉落盘一轮一条浓缩摘要，避免每个 SSE delta 块
   * 都写一条轨迹把抽屉刷成数百行滚动条。
   */
  const MAX_REASONING_TRAJ_CHARS = 240;

  /** 本次模型请求累计的推理原文（请求结束时统一 flush 为一条 reasoning 轨迹）。 */
  let reasoningBuf = '';

  /**
   * 本次模型请求是否已经向面板推送过增量（每次发请求前清零）。
   *
   * 只为一件事服务：被上游以 413 拒绝时能不能降级重发。**已经推出去的正文收不回来** ——
   * 重发会让同一段内容在气泡里出现两遍，用户看到的是"回答重复了"而不是"重试了"，
   * 比直接报错更难排查。所以有增量就一律不重发。
   */
  let pushedSinceRequest = false;

  /**
   * 每个增量到达时的统一投影（推理 / 正文分流）。
   * 收束请求复用同一条通路，保证流式渲染与结束时的定妆完全一致。
   *
   * 正文增量会先过一遍围栏过滤器：模型把工具调用写在正文里（```toolcall / ```json），
   * 原样推出的话每轮调用的原始 JSON 会永久留在答案气泡里，还会被扩展写进 `.codehelm/history.json`。
   * 过滤器只吞「确实解析成工具调用」的块（见 toolcall.ts），代码块与普通 JSON 不受影响。
   */
  const streamChunk = (c: StreamChunk) => {
    pushedSinceRequest = true;
    if (ctx.isCanceled() || abort.signal.aborted) {
      abort.abort();
      return;
    }
    if (c.type === 'reasoning') {
      ctx.notify(EVENTS.ReasoningDelta, { sessionId: ctx.sessionId, delta: c.text });
      reasoningBuf += c.text;
    } else {
      const visible = fenceFilter ? fenceFilter.push(c.text) : c.text;
      if (visible) ctx.notify(EVENTS.MessageDelta, { sessionId: ctx.sessionId, delta: visible });
    }
  };

  /**
   * 把过滤器缓冲里剩下的正文吐出去（轮末调用）。
   *
   * 必须显式收尾：未闭合的围栏在流结束时要按原样展示，否则模型的坏输出会被静默吞掉，
   * 用户只看到半句话，反而更难诊断。`flush` 后再换新过滤器，保证轮与轮之间不串。
   */
  const flushVisibleText = () => {
    if (!fenceFilter) return;
    const tail = fenceFilter.flush();
    if (tail) ctx.notify(EVENTS.MessageDelta, { sessionId: ctx.sessionId, delta: tail });
  };

  /** 把本轮累计的推理流浓缩成**一条**轨迹记录落盘（无 tool/ok 等结构化字段）。 */
  const flushReasoningTrajectory = () => {
    const raw = reasoningBuf.replace(/\s+/g, ' ').trim();
    reasoningBuf = '';
    if (!raw) return;
    const summary =
      raw.length > MAX_REASONING_TRAJ_CHARS ? raw.slice(0, MAX_REASONING_TRAJ_CHARS) + '…' : raw;
    trajectory('reasoning', summary);
  };

  /** 轮次耗尽时追加的指令：明确"不要再调工具"，逼模型用已收集的信息给结论。 */
  const FINAL_ANSWER_INSTRUCTION =
    '（系统提示）工具调用轮次已达上限，不能再调用任何工具。请立即基于上面已经获得的信息，' +
    '直接给出最终结论（中文、简洁，含关键判断与依据）。若信息仍不足以回答，请明确说明还缺什么、' +
    '下一步该看哪里；不要输出任何工具调用格式。';

  /**
   * 收束请求本身失败 / 仍没有正文时的兜底告知——绝不静默收场。
   *
   * `why` 由调用方给：停下来的原因不止"轮次用尽"一种（累计 token 超预算也算），
   * 写死"工具调用已达上限"会在预算停机时给出错误归因。
   */
  const exhaustedNotice = (why: string) =>
    `\n\n> ⚠️ ${why}，未能生成完整结论。` +
    '上方「过程」里保留了已完成的步骤；你可以直接再发一条消息让我继续，' +
    '或把问题收窄一些（例如指定具体文件）以便更快作答。\n\n';

  /**
   * 写入类工具连续失败达阈值时的收尾文案（批次 11-2）。
   *
   * 纪律与既有失败文案一致：**不报"已完成"、不猜原因**。只说三件事 ——
   * 哪一类失败、已达阈值、没有继续尝试；再给两条具体出路。
   * 「连续」二字必须出现：阈值是连续口径，写成"失败 N 次"会让用户以为在数总数。
   */
  const writeFailureNotice = (streak: number) =>
    `\n\n> ⚠️ 写入类工具连续失败 ${streak} 次（阈值 ${maxWriteFailures}），已停止继续尝试修改文件。\n` +
    '> 每次失败的具体原因见上方对应的工具行。\n' +
    '> 你可以确认文件路径与原文后再发一条消息，或在设置里调整 `codehelm.agent.maxWriteFailures`。\n\n';

  /**
   * 累计 token 预算达上限时的收尾文案。
   *
   * 与写入失败文案同一条纪律：说清"哪条闸门、什么数值、接下来还能做什么"，不猜原因、
   * 不假装完成。数字必须带"约" —— 用量是本地估算，写成精确值会被当成账单。
   */
  const tokenBudgetNotice = () =>
    `\n\n> ⚠️ 本场会话累计约 ${sessionTokens} token，已达上限（${configuredSessionTokens}）。\n` +
    '> 接下来不再调用工具，只基于已有信息给出结论。\n' +
    '> 需要继续深入可以新开一场对话，或在设置里调整 `codehelm.agent.maxSessionTokens`。\n\n';

  /**
   * 本场会话的**可变**上下文预算，初值取自配置。
   *
   * 被上游以 413 拒绝时会砍半并**沿用**到后续轮次：若只降一次、下一轮又涨回原值，
   * 每轮都要先撞一次 413 再降级，白白多花两次往返；而 413 说明"这个体积上游确实收不下"，
   * 既然降了，就不该再涨回去。
   */
  let contextBudget = maxContextTokens;

  /**
   * 发一次模型请求：发送前裁剪上下文；被上游判定「请求体过大」时把预算减半再试。
   *
   * 抽出来的直接原因是**收束那一路原先根本不裁剪** —— 历史一旦超预算，收束请求必然被 413
   * 拒掉，用户拿到的就是"会话结束了，但没有任何结论"。统一之后三个调用点（主循环 / 计划阶段 /
   * 收束）走同一条通路，413 降级也自动对三处生效。
   *
   * 不在内部 try/catch 里收尾：失败之后怎么办由调用方按自己的语义决定（主循环报错并结束会话、
   * 收束返回 false 让外层报 error）。在这里吞掉只会丢掉"是哪个阶段失败的"这一上下文。
   */
  async function sendModelRequest(
    stage: string,
    tools?: ToolDefinition[],
  ): Promise<ChatCompletionResult> {
    // 最多降级两次（预算 → 1/2 → 1/4）。再往下裁就只剩 system + user，降级已无意义。
    for (let attempt = 0; ; attempt++) {
      pushedSinceRequest = false;

      const prevLen = messages.length;
      const compacted = await compactMessagesWithBudget(messages, {
        mode: compactionMode,
        maxTokens: contextBudget,
        model: attempt === 0 ? config.model : undefined,
        signal: abort.signal,
        // 413 紧急降级重试阶段绝不再发额外语义压缩请求，统一走零延迟确定性压缩
        forceDeterministic: attempt > 0,
      });
      if (compacted.compactionUsage) {
        sessionTokens += compacted.compactionUsage.total;
        trajectory(
          'system',
          `语义压缩调用（约 ${compacted.compactionUsage.total} token，累计约 ${sessionTokens}）`,
          { tokens: compacted.compactionUsage },
        );
      }
      if (compacted.compacted) {
        const modeTag =
          compacted.mode === 'semantic'
            ? '语义摘要'
            : compacted.fallback
              ? '确定性回退'
              : '确定性摘要';
        trajectory(
          'system',
          `上下文裁剪${stage}（${modeTag}）：${prevLen} → ${compacted.messages.length} 条消息` +
            `（压缩 ${compacted.evictedUnits} 轮，约 ${compacted.tokensBefore} → ` +
            `${compacted.tokensAfter} token / 预算 ${contextBudget}）`,
        );
        // 就地收缩：丢弃已压缩掉的最旧轮次，避免完整历史（含大 tool 输出）随轮次累积占用内存
        messages.length = 0;
        messages.push(...compacted.messages);
        if (
          currentTodos.length > 0 &&
          messages[0]?.role === 'system' &&
          typeof messages[0].content === 'string'
        ) {
          const base = messages[0].content.split(TODO_BLOCK_MARKER)[0];
          const todoText = formatTodosForPrompt(currentTodos);
          if (todoText) {
            messages[0] = { ...messages[0], content: `${base}${TODO_BLOCK_MARKER}${todoText}` };
          }
        }
      }

      try {
        reasoningBuf = '';
        try {
          return await config.model.chat(messages, {
            signal: abort.signal,
            idleTimeoutMs: config.idleTimeoutMs,
            temperature: config.temperature,
            maxTokens: config.maxTokens,
            tools,
            onChunk: streamChunk,
          });
        } finally {
          flushReasoningTrajectory();
        }
      } catch (err) {
        const status = (err as { httpStatus?: number } | null)?.httpStatus;
        // 只有"请求体过大"才降级。其余失败（429 / 5xx / 网络）的重试策略属于模型层
        // 的 withRetry，在这里重试会与它叠成两层退避。
        if (status !== 413) throw err;
        // 已经推送过增量：重发会把同一段正文在气泡里再推一遍，宁可报错也不重发
        if (pushedSinceRequest) throw err;
        if (attempt >= 2) throw err;

        const nextBudget = Math.floor(contextBudget / 2);
        if (nextBudget < MIN_CONTEXT_TOKENS) throw err;
        // 先试算：砍半后若一条都裁不掉（剩下的全是 pinned，或结构不满足裁剪前提），
        // 再发一次只会拿到同一个 413 —— 直接抛原错，不空转。
        const wouldBe =
          compactionMode === 'off'
            ? estimateMessageTokens(applyTokenBudget(messages, nextBudget))
            : compactMessagesDeterministic(messages, nextBudget).tokensAfter;
        if (wouldBe >= estimateMessageTokens(messages)) throw err;

        contextBudget = nextBudget;
        // 重试等同一次全新请求：过滤器里的半截缓冲不能带进下一份响应，否则围栏会被拆成两段
        if (fenceFilter) fenceFilter = createToolCallFenceFilter();
        trajectory(
          'system',
          `上游判定请求体过大（HTTP 413），上下文预算降为 ${contextBudget} token 后重试`,
        );
      }
    }
  }

  /**
   * 收束回答：轮次用尽后追加一条"不要再调工具"的指令，并且**不提供工具定义**，
   * 让模型用已收集的信息给出最终结论。
   *
   * 为什么非有这一步不可：主循环在轮次耗尽时只是退出 `for`，随后直接报 `completed`。
   * 而工具调用轮里模型的正文通常只有一句"我先看看…"，于是用户看到的是一屏工具行加半句
   * 开场白，然后会话"自动中断"、什么结论都没有——这正是「agent 并没有返回任何信息、
   * 也不明确执行到哪一步」的根因。
   */
  const requestFinalAnswer = async (
    // 文案沿用既有的「工具调用已达上限」：它同时用于面板上的兜底告知，
    // 改动会让用户看到一句与历史会话不同、也与既有测试不符的话。
    stopReason = `工具调用已达上限（${maxRounds} 轮）`,
  ): Promise<boolean> => {
    // 收束请求刻意不提供工具：此时正文里若出现 fenced 块，它是**内容**（用户可能就是在问
    // 工具调用格式），而不是一次调用 —— 所以这里必须关掉过滤器。
    fenceFilter = null;
    trajectory('system', `${stopReason}，转为收束回答（不再提供工具）`);
    // `pinned`：这条指令是本次请求的**唯一意图**。收束请求现在也会走裁剪，
    // 一旦它被当成"最旧的可裁单元"丢掉，模型就不知道自己该收尾了 —— 那不叫省 token，叫跑偏。
    messages.push({ role: 'user', content: FINAL_ANSWER_INSTRUCTION, pinned: true });
    try {
      // 走过与主循环同一条发送通路：收束**同样要裁剪**。此前这一步直接调 model.chat，
      // 历史一旦超预算就必被 413 拒掉 —— 于是"收束"本身成了会话里最脆的一次请求。
      // 刻意不传 tools：模型无法再发起工具调用，只能作答。
      const result = await sendModelRequest('（收束）');
      recordModelUsage(messages, result); // P2-8：收束请求同样计入成本
      if (ctx.isCanceled() || abort.signal.aborted) return true; // 取消由调用方另行判定
      ctx.notify(EVENTS.MessageDone, { sessionId: ctx.sessionId });
      if (!(result.content ?? '').trim()) {
        ctx.notify(EVENTS.MessageDelta, {
          sessionId: ctx.sessionId,
          delta: exhaustedNotice(stopReason),
        });
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[codehelm-daemon] 收束回答失败（session=${ctx.sessionId}）：${msg}`);
      ctx.notify(EVENTS.Error, {
        sessionId: ctx.sessionId,
        code: ERROR_CODES.InternalError,
        message: `收束回答失败：${msg}`,
      });
      ctx.notify(EVENTS.MessageDelta, {
        sessionId: ctx.sessionId,
        delta: exhaustedNotice(stopReason),
      });
      // 返回 false 让调用方以 reason=error 收尾：已经报了 error，却宣称"已完成"是自相矛盾的，
      // 而"会话为什么结束"正是用户最需要看懂的信息。
      return false;
    }
  };

  /**
   * P2-7 计划阶段：只调研、不改动，产出一份计划交给用户批准。
   *
   * 三条硬约束：
   *  ① **只提供只读工具** —— "批准前什么都不改"是计划模式的全部承诺，靠提示词约束不可靠，
   *     必须在工具清单这一层就拿掉 write_file / apply_patch / bash_execute；
   *  ② 调研预算与执行预算**分开计数**（`DEFAULT_PLAN_MAX_ROUNDS`）—— 共用一份的话，
   *     计划阶段读得越多、批准后可用的轮次越少，用户看到的是"批准完直接没轮次了"；
   *  ③ 系统提示词换成计划版，但**保留调研得到的工具结果** —— 执行阶段直接复用，
   *     既省一轮往返，也让"计划里写的路径"和"执行时读到的内容"是同一份。
   *
   * 跑满调研预算时的收束方式与主循环同源：不传 tools 再问一次，而不是把"没计划"丢给用户。
   */
  async function runPlanPhase(): Promise<PlanPhaseOutcome> {
    const originalSystem = messages[0];
    // 用 baseSystem 而不是 SYSTEM_PROMPT：否则长期记忆会在计划阶段整段消失 ——
    // 而"用户要求过什么"恰恰是调研阶段最该遵守的东西。
    messages[0] = { role: 'system', content: `${baseSystem}\n\n${PLAN_SYSTEM_APPENDIX}` };
    let plan = '';
    let failure: PlanPhaseOutcome | null = null;
    try {
      for (let round = 0; round < DEFAULT_PLAN_MAX_ROUNDS; round++) {
        if (ctx.isCanceled() || abort.signal.aborted) {
          failure = { ok: false, reason: 'canceled' };
          break;
        }
        fenceFilter = createToolCallFenceFilter();
        let content = '';
        let nativeToolCalls: ToolCall[] | undefined;
        let failed: Error | null = null;
        try {
          // 与主循环同一条发送通路（裁剪 + 413 降级 + 轨迹），这里只多一个"阶段"标签：
          // 计划阶段的裁剪此前是独立的一份实现，两处一旦分叉就会出现"主循环降级了、计划阶段没有"。
          const result = await sendModelRequest('（计划阶段）', READONLY_TOOL_DEFINITIONS);
          content = result.content;
          nativeToolCalls = result.toolCalls;
          recordModelUsage(messages, result); // P2-8：计划阶段调研的 token 也计入
        } catch (err) {
          failed = err instanceof Error ? err : new Error(String(err));
        }
        flushVisibleText();
        if (ctx.isCanceled() || abort.signal.aborted) {
          failure = { ok: false, reason: 'canceled' };
          break;
        }
        if (failed) {
          console.error(
            `[codehelm-daemon] 计划阶段模型调用失败（session=${ctx.sessionId}）：${failed.message}`,
          );
          ctx.notify(EVENTS.Error, {
            sessionId: ctx.sessionId,
            code: ERROR_CODES.InternalError,
            message: `计划阶段模型调用失败：${failed.message}`,
          });
          ctx.notify(EVENTS.MessageDelta, {
            sessionId: ctx.sessionId,
            delta: '\n\n[计划阶段已中止]',
          });
          failure = { ok: false, reason: 'error' };
          break;
        }
        ctx.notify(EVENTS.MessageDone, { sessionId: ctx.sessionId });

        const calls =
          nativeToolCalls && nativeToolCalls.length > 0 ? nativeToolCalls : parseToolCalls(content);
        if (calls.length === 0) {
          plan = content.trim(); // 不再调工具 => 计划已流式输出完毕
          break;
        }
        messages.push({ role: 'assistant', content, toolCalls: nativeToolCalls });
        for (const call of calls) {
          if (ctx.isCanceled()) break;
          const toolOutput = await dispatchTool(ctx, call, caps, config, trajectory);
          // 计划阶段只有只读工具，不参与写入失败计数（批次 11-2 只数 write_file / apply_patch）
          messages.push({
            role: 'tool',
            content: `tool=${call.tool}\n${toolOutput.text}`,
            toolCallId: call.id,
          });
        }
      }

      if (!failure && !plan) {
        // 调研预算用尽仍在调工具：收束成一次不带工具定义的请求，逼模型把已知信息写成计划。
        trajectory(
          'system',
          `计划阶段调研轮次已达上限（${DEFAULT_PLAN_MAX_ROUNDS} 轮），转为直接产出计划`,
        );
        messages.push({ role: 'user', content: PLAN_COLLAPSE_INSTRUCTION });
        fenceFilter = null; // 不提供工具时，正文里的围栏是内容而非调用（与 requestFinalAnswer 同理）
        try {
          reasoningBuf = '';
          let r: ChatCompletionResult;
          try {
            r = await config.model.chat(messages, {
              signal: abort.signal,
              idleTimeoutMs: config.idleTimeoutMs,
              temperature: config.temperature,
              maxTokens: config.maxTokens,
              onChunk: streamChunk,
            });
          } finally {
            flushReasoningTrajectory();
          }
          if (ctx.isCanceled() || abort.signal.aborted) failure = { ok: false, reason: 'canceled' };
          else {
            recordModelUsage(messages, r); // P2-8：计划收束请求
            ctx.notify(EVENTS.MessageDone, { sessionId: ctx.sessionId });
            plan = (r.content ?? '').trim();
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`[codehelm-daemon] 计划收束失败（session=${ctx.sessionId}）：${msg}`);
          ctx.notify(EVENTS.Error, {
            sessionId: ctx.sessionId,
            code: ERROR_CODES.InternalError,
            message: `计划收束失败：${msg}`,
          });
          failure = { ok: false, reason: 'error' };
        }
      }
    } finally {
      // 换回完整系统提示词：执行阶段仍受全部规则约束（调研结果**保留**在上下文里）。
      // 压缩摘要/裁剪明示一并带走：调研期间若发生过压缩，不能在切回执行阶段时静默丢失。
      if (originalSystem) messages[0] = carryCompactionSummary(originalSystem, messages[0]);
    }

    if (failure) return failure;
    return plan ? { ok: true, plan } : { ok: false, reason: 'empty' };
  }

  // ---- P2-7：计划模式先跑调研 + 计划阶段，批准后才进入主循环 --------------------
  if (params.planMode) {
    const outcome = await runPlanPhase();
    if (!outcome.ok) {
      unsubscribeCancel?.();
      if (outcome.reason === 'canceled') {
        ctx.notify(EVENTS.MessageDelta, { sessionId: ctx.sessionId, delta: '\n\n[已取消]' });
        ctx.notify(EVENTS.SessionEnded, { sessionId: ctx.sessionId, reason: 'canceled' });
        trajectory('system', 'session 结束：canceled（计划阶段被取消）');
      } else if (outcome.reason === 'empty') {
        // 明说"没产出计划"而不是静默收场：用户据此才知道该补什么信息、或关掉计划开关
        ctx.notify(EVENTS.MessageDelta, {
          sessionId: ctx.sessionId,
          delta:
            '\n\n> ⚠️ 计划阶段未能产出计划（模型没有给出可用内容）。' +
            '可以再发一条更具体的消息（把目标或要看的文件说清楚），或关掉输入框的「计划」开关直接执行。\n\n',
        });
        ctx.notify(EVENTS.SessionEnded, { sessionId: ctx.sessionId, reason: 'error' });
        trajectory('system', 'session 结束：error（计划阶段未产出计划）');
      } else {
        // 失败原因已由计划阶段内的 error 事件给出，这里只收尾（不重复转述、更不猜配置）
        ctx.notify(EVENTS.SessionEnded, { sessionId: ctx.sessionId, reason: 'error' });
        trajectory('system', 'session 结束：error（计划阶段失败）');
      }
      return;
    }

    const planId = `plan_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const planPayload: EventPlanRequest = { sessionId: ctx.sessionId, planId, plan: outcome.plan };
    ctx.notify(EVENTS.PlanRequest, planPayload);
    trajectory('plan', `plan.request ${planId}`);

    const approved = await ctx.waitForUser('plan', planPayload);
    trajectory('plan', `plan.respond ${approved ? 'approved' : 'rejected'}`, {
      // P2-8：计划被拒与审批被拒同属"用户说 no"，用同一个分类聚合（但这里没有 tool 维度）
      ok: approved,
      errorKind: approved ? undefined : 'approval-denied',
    });

    if (!approved) {
      // 用户不同意这份计划 => 未做任何改动就收尾。用 canceled 而不是 completed：
      // 「已取消」才是用户此刻看到的事实，报"已完成"会让他以为改动已经发生了。
      ctx.notify(EVENTS.MessageDelta, {
        sessionId: ctx.sessionId,
        delta: '\n\n[计划未批准] 已按你的决定停止，**没有改动任何文件**。',
      });
      ctx.notify(EVENTS.SessionEnded, { sessionId: ctx.sessionId, reason: 'canceled' });
      trajectory('system', 'session 结束：canceled（计划未获批准）');
      return;
    }

    // 批准：计划与补充意见一起回灌，主循环据此执行（工具集恢复为完整清单）。
    // pinned：这两条是**用户的授权事实**，上下文裁剪必须跳过（批次 11-1）—— 计划模式的调研
    // 本身就占满预算，执行几轮后它们会漂到数组头部成为最先被丢的东西，模型随即"忘记"批准内容。
    messages.push({
      role: 'assistant',
      content: `【已批准的计划】\n${outcome.plan}`,
      pinned: true,
    });
    messages.push({
      role: 'user',
      content: planApprovedInstruction(ctx.getPlanNote?.()),
      pinned: true,
    });
    trajectory('system', '计划已获批准，进入执行阶段');
  }

  /** 模型是否自己收的尾（不再调用工具 => 已有最终回答）。false 即轮次被耗尽。 */
  let concludedByModel = false;

  /**
   * 写入类工具的**连续**失败次数（批次 11-2）。
   *
   * 语义是连续而非累计，理由是两种口径对应两种事实：
   *  · 累计失败说明"这个环境一直不行"，但模型换写法后可能已经找到对的路；
   *  · 连续失败说明"每一次尝试都在撞同一堵墙"，正是需要停机的那种。
   * 一次写入成功即清零 —— 环境已证明可用，不该再被历史失败累加惩罚。
   */
  let writeFailureStreak = 0;
  /** 是否因写入类连续失败而停机。停机路径要**跳过** requestFinalAnswer（详见下方 break 处）。 */
  let haltedByWriteFailures = false;

  /**
   * 是否因累计 token 超预算而停机。
   *
   * 与 `haltedByWriteFailures` 的处理**刻意不同**：写入连续失败说明"每一次尝试都在撞同一堵墙"，
   * 再问一次没有意义；而预算到顶只是"没额度继续调研"，手上的信息通常够给一段结论，
   * 所以这条路径仍然走一次收束请求，让用户拿到解释而不是空白。
   */
  let haltedByTokenBudget = false;

  for (let round = 0; round < maxRounds; round++) {
    if (ctx.isCanceled()) break;

    // 累计 token 闸门（宿主侧硬约束）：整场已超预算就不再发起工具轮请求。
    // 判定放在每轮**开头**而不是记完账立刻停 —— 这样已经发出的那次请求一定被完整收下，
    // 不会出现"模型正答到一半被计费逻辑掐断"。
    if (sessionTokens >= maxSessionTokens) {
      haltedByTokenBudget = true;
      break;
    }

    let content = '';
    let nativeToolCalls: ToolCall[] | undefined;
    let streamFailed: Error | null = null;
    // 每轮独立一个过滤器：上一轮的缓冲已在轮末 flush，不跨轮复用（否则上一轮残留的
    // 半截围栏会吃掉本轮正文）。
    fenceFilter = createToolCallFenceFilter();

    try {
      const result = await sendModelRequest('', toolDefinitions);
      content = result.content;
      nativeToolCalls = result.toolCalls;
      recordModelUsage(messages, result); // P2-8：主循环每轮的 token 用量
    } catch (err) {
      streamFailed = err instanceof Error ? err : new Error(String(err));
    }

    // 轮末收尾过滤器：先于 message.done（面板据此定妆当前气泡），也覆盖上面的失败分支
    flushVisibleText();

    if (ctx.isCanceled() || abort.signal.aborted) break;
    if (streamFailed) {
      // 真机排查：daemon.log 此前只有启动行，模型失败的真实原因（HTTP 状态 / 上游原文）
      // 既不落盘也不进会话历史，事后完全无法诊断。这里 console.error 会被 logFile 的 tee
      // 镜像到 <workspace>/.codehelm/logs/daemon.log。
      console.error(
        `[codehelm-daemon] 模型调用失败（session=${ctx.sessionId}，第 ${round + 1}/${maxRounds} 轮）：${streamFailed.message}`,
      );
      ctx.notify(EVENTS.Error, {
        sessionId: ctx.sessionId,
        code: ERROR_CODES.InternalError,
        message: `模型调用失败：${streamFailed.message}`,
      });
      // 这里只做"本轮已中止"的收束，不重复转述原因、更不做配置层面的猜测：
      // 具体原因由上面的 error 事件给出（model.ts 已按 HTTP 状态翻译成人话）。
      // 曾经这里硬写"请检查 apiKey 与 model 配置"，而上游返回 402 余额不足时，
      // 与配置毫无关系的这句话会把用户引到错误的排查方向。
      ctx.notify(EVENTS.MessageDelta, { sessionId: ctx.sessionId, delta: '\n\n[本轮已中止]' });
      ctx.notify(EVENTS.SessionEnded, {
        sessionId: ctx.sessionId,
        reason: 'error',
        error: streamFailed.message,
      });
      trajectory('system', 'session 错误（模型调用失败）');
      return;
    }

    ctx.notify(EVENTS.MessageDone, { sessionId: ctx.sessionId });

    // 原生 function calling 优先；无原生调用时兜底解析 fenced 文本
    const calls =
      nativeToolCalls && nativeToolCalls.length > 0 ? nativeToolCalls : parseToolCalls(content);
    if (calls.length === 0) {
      concludedByModel = true; // 无工具调用 => 最终回答已流式输出
      break;
    }

    messages.push({ role: 'assistant', content, toolCalls: nativeToolCalls });

    // 扇出封顶（宿主侧硬约束）：一轮里有几个调用由模型自己决定，宿主必须自己设上限。
    // 不加这一层时，模型一轮塞几十个 read_file，宿主就串行执行几十次、回灌几十条结果，
    // 一次把上下文预算吃到只剩 system + user —— 那一轮它丢掉了全部调研成果。
    const executedCalls = calls.slice(0, maxToolCallsPerRound);
    const devMode = !!params.devMode;
    for (const call of executedCalls) {
      if (ctx.isCanceled()) break;
      const harnessRuntime: HarnessToolRuntime = {
        harnessConfig,
        signal: abort.signal,
        setTodos: (next) => {
          currentTodos = next;
        },
      };
      const toolStart = Date.now();
      if (config.serviceRegistry) {
        const beforeWarns = await config.serviceRegistry.runBeforeTool(call.tool, call.input);
        for (const w of beforeWarns) trajectory('system', `扩展钩子警告：${w}`);
      }
      const outcome = await dispatchTool(
        ctx,
        call,
        caps,
        config,
        trajectory,
        devMode,
        harnessRuntime,
      );
      if (config.serviceRegistry) {
        const afterWarns = await config.serviceRegistry.runAfterTool(
          call.tool,
          outcome.ok,
          Date.now() - toolStart,
        );
        for (const w of afterWarns) trajectory('system', `扩展钩子警告：${w}`);
      }
      messages.push({
        role: 'tool',
        content: `tool=${call.tool}\n${outcome.text}`,
        toolCallId: call.id,
      });
      // 批次 11-2：写入类成功清零，写入类系统侧失败 +1。
      // 其余（用户拒绝 / 策略拒绝 / 工具禁用 / 只读 / bash）一律不动计数 —— 理由见
      // `isCountableWriteFailure` 的三道过滤。
      if (WRITE_TOOLS.has(call.tool) && outcome.ok) writeFailureStreak = 0;
      else if (isCountableWriteFailure(call.tool, outcome)) writeFailureStreak++;
    }

    // 被截掉的调用**仍然要逐条补一条"未执行"的 tool 结果**：原生 function calling 要求每个
    // tool_call 都有对应响应，缺一条整轮请求会被上游判为非法（400），那比少执行几个工具更糟。
    // 取消时不补：这一轮的 messages 不会再被发出，补了只是噪声。
    const skippedCount = calls.length - executedCalls.length;
    if (skippedCount > 0 && !ctx.isCanceled()) {
      for (const call of calls.slice(executedCalls.length)) {
        messages.push({
          role: 'tool',
          content:
            `tool=${call.tool}\n未执行：单轮工具调用数（${calls.length}）超过上限（${maxToolCallsPerRound}），` +
            '本轮只执行了前若干个。若仍需要这项信息，请下一轮重新发起，并优先挑最关键的几项。',
          toolCallId: call.id,
        });
      }
      trajectory(
        'system',
        `单轮工具调用数 ${calls.length} 超过上限 ${maxToolCallsPerRound}，仅执行前 ${maxToolCallsPerRound} 个`,
      );
    }
    // 达阈值即停：跳出轮次循环，并且**不走** requestFinalAnswer ——
    // 那一步同样要发一次模型请求，而这里的语义就是"不再问了"。
    if (writeFailureStreak >= maxWriteFailures) {
      haltedByWriteFailures = true;
      break;
    }
  }

  // 收束阶段之前也要能感知取消，所以取消订阅推迟到真正收尾时再解绑。
  if (ctx.isCanceled() || abort.signal.aborted) {
    unsubscribeCancel?.();
    ctx.notify(EVENTS.MessageDelta, { sessionId: ctx.sessionId, delta: '\n\n[已取消]' });
    ctx.notify(EVENTS.SessionEnded, { sessionId: ctx.sessionId, reason: 'canceled' });
    trajectory('system', 'session 结束：canceled');
    return;
  }

  // 批次 11-2：写入类连续失败达阈值 —— 直接收尾，不再向模型发任何请求。
  if (haltedByWriteFailures) {
    unsubscribeCancel?.();
    ctx.notify(EVENTS.MessageDelta, {
      sessionId: ctx.sessionId,
      delta: writeFailureNotice(writeFailureStreak),
    });
    // reason=error 而非 canceled：用户没取消，是系统主动放弃继续尝试。
    // 更不能报 completed —— 那会让"一次没改成的会话"看起来像成功了。
    ctx.notify(EVENTS.SessionEnded, { sessionId: ctx.sessionId, reason: 'error' });
    trajectory(
      'system',
      `session 结束：error（写入类工具连续失败 ${writeFailureStreak} 次，达阈值 ${maxWriteFailures}）`,
    );
    return;
  }

  let finalAnswerOk: boolean;
  if (concludedByModel) {
    finalAnswerOk = true;
  } else if (haltedByTokenBudget) {
    // 预算到顶也要给人一句话：先播报"为什么停"，再走一次不带工具的收束请求。
    // 收束本身只多花一次请求，却是"会话结束时用户能得到解释"的唯一保证。
    ctx.notify(EVENTS.MessageDelta, { sessionId: ctx.sessionId, delta: tokenBudgetNotice() });
    finalAnswerOk = await requestFinalAnswer(
      `累计 token 预算已达上限（约 ${sessionTokens} / ${maxSessionTokens}）`,
    );
  } else {
    finalAnswerOk = await requestFinalAnswer();
  }

  unsubscribeCancel?.();
  if (ctx.isCanceled() || abort.signal.aborted) {
    // 收束期间被取消：按取消收尾，不报 completed（避免"看起来成功了"）
    ctx.notify(EVENTS.MessageDelta, { sessionId: ctx.sessionId, delta: '\n\n[已取消]' });
    ctx.notify(EVENTS.SessionEnded, { sessionId: ctx.sessionId, reason: 'canceled' });
    trajectory('system', 'session 结束：canceled');
    return;
  }
  const endReason = finalAnswerOk ? 'completed' : 'error';
  if (config.serviceRegistry) {
    const endWarns = await config.serviceRegistry.runSessionEnd(endReason);
    for (const w of endWarns) trajectory('system', `扩展钩子警告：${w}`);
  }
  ctx.notify(EVENTS.SessionEnded, {
    sessionId: ctx.sessionId,
    reason: endReason,
  });
  trajectory('system', `session 结束：${finalAnswerOk ? 'completed' : 'error（收束回答失败）'}`);
}

// ---------------------------------------------------------------------------
// 消息构建
// ---------------------------------------------------------------------------

/**
 * 组装首轮消息。
 *
 * `system` 由调用方给（缺省仍是 `SYSTEM_PROMPT`）：长期记忆要拼在它尾部，
 * 而这里若继续硬写常量，记忆就只能靠"每个调用点各自记住"，迟早漏一处
 * （计划阶段曾经就是这样把提示词整段换掉，连记忆一起换没了）。
 */
function buildMessages(
  prompt: string,
  attachments: SessionSendParams['attachments'],
  system: string = SYSTEM_PROMPT,
): ChatMessage[] {
  const parts: string[] = [`用户请求：\n${prompt}`];
  const images: ChatContentPart[] = [];
  for (const a of attachments ?? []) {
    switch (a.kind) {
      case 'file':
        parts.push(
          `\n<file path="${a.path ?? ''}" name="${a.name ?? ''}" language="${a.language ?? ''}">\n` +
            (a.contentOmitted
              ? '<!-- 内容过大已省略，请用 read_file 工具读取 -->'
              : (a.content ?? '')) +
            '\n</file>',
        );
        break;
      case 'selection':
        parts.push(`\n<selection path="${a.path ?? ''}">\n${a.content ?? ''}\n</selection>`);
        break;
      case 'diagnostics':
        parts.push(`\n<diagnostics>${JSON.stringify(a.diagnostics ?? [])}</diagnostics>`);
        break;
      case 'gitStatus':
        parts.push(`\n<git-status>\n${a.gitStatus ?? ''}\n</git-status>`);
        break;
      case 'text':
        parts.push(`\n<text>${a.text ?? ''}</text>`);
        break;
      case 'image':
        // 图片不能折进文本里（base64 塞进 <file> 只会变成噪声）。它以独立内容块参与请求，
        // 文本侧只留一行**位置标记**：多张图时模型据此知道"第 2 张"指的是哪一张。
        if (a.mimeType && a.dataBase64) {
          images.push({ type: 'image', mimeType: a.mimeType, dataBase64: a.dataBase64 });
          parts.push(`\n[图片 ${images.length}${a.name ? `：${a.name}` : ''}]`);
        }
        break;
    }
  }
  const text = parts.join('\n');
  return [
    { role: 'system', content: system },
    {
      role: 'user',
      // 没有图片时**保持纯字符串**：改造前后请求体逐字节一致（"加一个能力"不该
      // 动到不使用它的请求）。有图片才升格为内容块数组。
      content: images.length > 0 ? [{ type: 'text' as const, text }, ...images] : text,
    },
  ];
}

// ---------------------------------------------------------------------------
// 标题生成
// ---------------------------------------------------------------------------

/** 标题最大长度（与 sessionHistory 的截断同值，保持一致）。 */
const TITLE_MAX = 40;

/** 标题生成用的 system 提示（测试据此识别标题生成请求）。 */
export const TITLE_SYSTEM_PROMPT =
  '你是标题生成器。根据用户的请求生成一个不超过 40 字的中文标题，直接输出标题本身，不要解释、标点或引号。';

/** 用模型把用户请求总结成简洁标题（≤40 字）；失败 / 空 / 超时（5s）兜底 prompt 前 40 字。 */
export async function generateTitle(model: ChatModel, prompt: string): Promise<string> {
  const fallback = prompt.slice(0, TITLE_MAX);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 5000);
  try {
    const result = await model.chat(
      [
        { role: 'system', content: TITLE_SYSTEM_PROMPT },
        { role: 'user', content: prompt },
      ],
      { signal: abort.signal, idleTimeoutMs: 0, maxRetries: 0 }, // 标题生成已由外层 5s 定时器兜底
    );
    const t = (result.content ?? '').replace(/\s+/g, ' ').trim();
    return t ? t.slice(0, TITLE_MAX) : fallback;
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// 上下文 token 预算
// ---------------------------------------------------------------------------

// 上下文预算的缺省值收在 `shared/protocol.ts`（扩展与 daemon 共用）——
// 这里原先还留着一份本地 48K 拷贝，数值虽相同，却是"第二份真相"，一并删掉。

/**
 * 上下文预算的**下限**，与 `codehelm.agent.maxContextTokens` 配置项的最小值保持一致。
 *
 * 413 降级时预算会被反复砍半，砍到这个值就不再往下：再低就只剩 system + user，
 * 已经不具备回答问题的信息量 —— 那样的"降级"等于清空上下文重问一遍。
 */
const MIN_CONTEXT_TOKENS = 4000;

// 统一复用 contextCompaction.ts 的 token 估算与裁剪明示常量，对外保持原导出契约兼容。
export { CONTEXT_TRIM_NOTICE_PREFIX, estimateTokens, IMAGE_TOKEN_ESTIMATE };

const CONTEXT_TRIM_NOTICE = `${CONTEXT_TRIM_NOTICE_PREFIX}更早的对话已按上下文预算移除；如需早前细节，请重新读取文件或让用户补充。`;

/** 把裁剪明示挂到 system 消息上（返回**新对象**，不污染调用方持有的那条）。 */
function withTrimNotice(system: ChatMessage): ChatMessage {
  const kept = contentToText(system.content)
    .split('\n')
    .filter((line) => !line.startsWith(CONTEXT_TRIM_NOTICE_PREFIX));
  return { ...system, content: [...kept, CONTEXT_TRIM_NOTICE].join('\n') };
}

/**
 * 丢最旧的**可裁单元**（assistant + 紧随的 tool 结果）直到回到预算内；`pinned` 的一律跳过。
 *
 * 返回值是**停机收口**：一个可裁单元都没有时（例如剩下的全是 pinned）返回 false，
 * 调用方据此知道"超预算但裁不动"，不会空转 —— 写成 `while + splice` 而漏了这个出口就是死循环。
 * tool 结果必须跟着它的 assistant 一起走，否则原生 toolCalls/toolCallId 配对会被拆散。
 */
function dropOldestUnits(s: ChatMessage[], maxTokens: number): boolean {
  let dropped = false;
  while (s.length > 2 && estimateMessageTokens(s) > maxTokens) {
    let start = 2;
    while (start < s.length && s[start].pinned) start++;
    if (start >= s.length) break; // 剩下的全是不可裁单元：停
    let end = start + 1;
    while (end < s.length && s[end].role === 'tool') end++;
    s.splice(start, end - start);
    dropped = true;
  }
  return dropped;
}

/**
 * 上下文预算裁剪：超出 maxTokens 时从最旧的工具轮次（assistant + 紧随的 tool 结果）
 * 整轮向前丢弃，保留 system + 初始 user + 最近轮次；整轮裁剪不拆散原生 toolCalls/toolCallId 配对。
 *
 * 批次 11-1 追加两条纪律：
 *  - `pinned` 单元（用户已批准的计划与批准时的补充意见）**永不裁剪**；
 *  - 真裁了东西才挂裁剪明示，并**再收一轮**（明示自己也占 token，否则会"越裁越长"）；
 *    没裁动就原样返回，保住"未变即同一引用"的既有语义。
 */
export function applyTokenBudget(messages: ChatMessage[], maxTokens: number): ChatMessage[] {
  if (estimateMessageTokens(messages) <= maxTokens || messages.length <= 2) return messages;
  // 不变量：[0]=system，[1]=user(初始)，[2]=assistant（首轮，其后为 tool* 轮次序列）；非此结构不裁剪（防御外部误用）
  if (
    messages[0].role !== 'system' ||
    messages[1].role !== 'user' ||
    messages[2]?.role !== 'assistant'
  )
    return messages;
  const copy = messages.slice();
  if (!dropOldestUnits(copy, maxTokens)) return messages;
  copy[0] = withTrimNotice(copy[0]);
  dropOldestUnits(copy, maxTokens);
  return copy;
}

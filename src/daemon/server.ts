/**
 * CodeHelm 参考 daemon：WebSocket/JSON-RPC 服务端。
 *
 * 安全设计（对应方案"工程化核心关注点"）：
 *  - 仅绑定 127.0.0.1（默认随机端口）
 *  - 打开握手必须携带 `Authorization: Bearer <token>`（verifyClient 校验）
 *  - 拒绝来自浏览器 Origin 的连接（防跨站 WebSocket 劫持 CSWSH）
 *  - token 通过环境变量/启动参数传入，不写盘（可选 --port-file 只写端口）
 *
 * P1 加固：
 *  - 会话状态机 + 事件缓冲（session.resume 断线续跑）
 *  - 审批/补丁强校验（归属 + expiresAt 过期拒绝）
 *  - 路径护栏（patch / file.read 目标必须位于工作区 / allowedDirs 内）
 *  - 能力分级（allowedTools / allowedDirs / maxConcurrency）
 *  - 多会话并发（同一会话串行，不同会话并行）
 *
 * P2-6 会话级事务回滚：
 *  - 写盘 / 改编辑器之前留影子快照（`.codehelm/snapshots/<会话>/`），`session.rollback` 一键还原
 *  - 运行中的会话拒绝回滚；编辑器里有未保存改动的文件一律跳过并如实回报
 */
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { WebSocket, WebSocketServer, RawData } from 'ws';
import { isLoopbackBaseUrl } from '../modelPresets';
import {
  CompactionMode,
  EVENTS,
  ERROR_CODES,
  isJsonRpcNotification,
  isJsonRpcRequest,
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
  METHODS,
  InitializeParams,
  InitializeResult,
  EventApprovalRequest,
  EventFilePatchPending,
  EventPlanRequest,
  EventTrajectory,
  PlanRespondParams,
  SessionCreateParams,
  SessionSendParams,
  SessionRollbackParams,
  SessionRollbackResult,
  ServicesListResult,
  HooksReloadResult,
  WorktreeDiffParams,
  WorktreeDiscardParams,
  WorktreeMergeParams,
  WorkspaceSyncDirtyParams,
} from '../../shared/protocol';
import { AgentContext, runFakeAgent } from './agent';
import { DirtyOverlay } from './dirtyOverlay';
import {
  ChatModel,
  createKeywordFakeModel,
  createModel as createProviderModel,
  withRetry,
} from './model';
import { RealAgentConfig, runRealAgent } from './realAgent';
import { RepoMapIndex } from './repoMap';
import { DEFAULT_APPROVAL_TTL_MS, Session, SessionManager } from './sessionManager';
import { canonicalize } from './paths';
import {
  defaultCapabilities,
  normalizeDeclaration,
  pendingRespondError,
  resolvePathWithin,
  rootDeclarationWarning,
  verifyHandshake,
} from './serverGuards';
// 仅作类型使用：显式 `import type` 表明 serverGuards 只借类型、不引入运行时依赖
// （否则 serverGuards → agent → tools 的隐式值导入会凭空造出一条模块环）。
import type { HandshakeInfo, NormalizedCapabilities } from './serverGuards';
import { SessionSnapshotStore } from './sessionSnapshot';
import { TrajectoryStore } from './trajectoryStore';
import { VSD_CODEHELM_VERSION } from '../../shared/version';
import { readBuildId } from '../../shared/buildId';
import { TrustStore } from './trust';
import { MemoryStore } from './memoryStore';
import { detectSandbox } from './sandbox';
import { loadProjectRulesSection } from './projectRules';
import { ServiceRegistry } from './serviceRegistry';
import { registerDeclarativeHooks } from './declarativeHooks';
import { WorktreeError, WorktreeManager } from './worktreeManager';
// 只借「按上限读前缀」这一个工具：file.read 的旧实现是整份 readFileSync 再截断，
// 工作区里出现几百 MB 的文件时会把 daemon 打到 OOM（见 tools.ts#readTextCapped）
import { MAX_RANGE_FILE_BYTES, readTextCapped } from './tools';

export interface DaemonServerOptions {
  token: string;
  /**
   * 主根：`.codehelm/`（会话/轨迹/快照/信任/记忆）、日志、端口文件、相对路径锚点、命令初始 cwd
   * 全部以它为准。
   */
  workspaceRoot: string;
  /**
   * 全部工作区根（可选，缺省 `[workspaceRoot]`）。
   *
   * 只影响「能读写到哪」这一件事：守卫、工具、沙箱的边界用它；存储与锚点仍只用主根。
   */
  workspaceRoots?: string[];
  preset?: string;
  apiKey?: string;
  port?: number;
  /** Agent 实现：mock | real | auto（缺省） */
  agent?: 'mock' | 'real' | 'auto';
  /** 模型 provider（P3.5+）：openai | anthropic | auto（缺省） */
  provider?: 'openai' | 'anthropic' | 'auto';
  /** 集成冒烟：agent=real 时用关键字假模型（不起网络） */
  fakeModel?: boolean;
  /** 端口就绪后回调（随机端口时用于上报） */
  onPort?: (port: number) => void;
  /** 可选服务注册表（Spec 007）：缺省自动创建，允许调用方/测试预先挂载自定义扩展槽 */
  serviceRegistry?: ServiceRegistry;
}

export interface DaemonServerHandle {
  port: number;
  /** Daemon 运行时服务注册表（只读视图，供同进程嵌入方/测试查验与注册槽位） */
  readonly serviceRegistry?: ServiceRegistry;
  /** 仅限同进程本地 Web 模式调用：动态新增并切换当前主工作区根。 */
  addWorkspaceRoot?(dir: string): string;
  close(): Promise<void>;
}

const MAX_READ_BYTES = 1024 * 1024; // file.read 单文件上限 1MB

/** 模型运行时配置（CLI 缺省 + initialize 覆盖；P0-4 后为连接级）。 */
/**
 * 会话结束时补「本次改动了几个文件」（批次 11-3）。
 *
 * 抽成独立函数只为一件事：**能单测**。若内联在 `notify` 拦截点里，覆盖它要起完整 server
 * （WebSocket + 会话 + 快照），成本远高于这段逻辑本身；而"读不出索引就不补"这个分支
 * 恰恰最容易写错 —— 写成 0 就会让面板得出"没什么可回滚"的误导性结论。
 *
 * 幂等：发射方自己算过（`changedFiles` 已有值）就不覆盖，以它为准。
 */
export function withChangedFiles<T extends { changedFiles?: number }>(
  params: T,
  count: () => number,
): T {
  if (!params || typeof params !== 'object') return params;
  if (params.changedFiles !== undefined) return params;
  try {
    const n = count();
    // 负数 / NaN 一律不写入：宁可没有这个字段（面板不提示），也不给一个错的数
    if (Number.isFinite(n) && n >= 0) params.changedFiles = n;
  } catch {
    // 快照索引读不出来 → 不补。面板据此不显示提示。
  }
  return params;
}

export interface RuntimeConfig {
  apiKey: string;
  preset?: string;
  baseURL: string;
  model: string;
  agent: 'mock' | 'real' | 'auto';
  provider: 'openai' | 'anthropic' | 'auto';
  /** 模型请求空闲超时（ms，P0-3）；undefined = 用模型层缺省（60s）；<= 0 关闭 */
  idleTimeoutMs?: number;
  /** Agent 循环预算（P2-2）：工具调用轮数上限 / 上下文 token 预算；undefined = 用协议缺省 */
  maxToolRounds?: number;
  maxContextTokens?: number;
  /** 写入类工具的连续失败阈值（批次 11-2）；undefined = 用协议缺省 `DEFAULT_MAX_WRITE_FAILURES` */
  maxWriteFailures?: number;
  /** 单轮工具调用执行上限；undefined = 用协议缺省 `DEFAULT_MAX_TOOL_CALLS_PER_ROUND` */
  maxToolCallsPerRound?: number;
  /** 整场会话累计 token 预算；undefined = 用协议缺省；`<= 0` = 关闭该闸门 */
  maxSessionTokens?: number;
  /** 采样温度（0–2）；undefined = 用模型层缺省（0.2），即不改动既有行为 */
  temperature?: number;
  /** 单次输出上限（max_tokens）；undefined / <= 0 = 不发送该字段，由服务端决定 */
  maxTokens?: number;
  /**
   * 长期记忆开关。`undefined` = 开启（见 `memoryEnabledIn`）。
   *
   * 默认开启的理由写在 `InitializeParams.memoryEnabled`：记忆为空时提示词一字不加，
   * 唯一差别是工具清单里多一个 `remember`，而它每次都要用户点「记住」。
   */
  memoryEnabled?: boolean;
  /** 轻量代码库索引开关；`undefined` = 默认开启。 */
  repoMapEnabled?: boolean;
  /** 长会话上下文自动压缩策略；`undefined` = 默认 `'auto'`。 */
  compactionMode?: CompactionMode;
}

/**
 * 本连接是否启用长期记忆。
 *
 * 单一判定点：`initialize` 的赋值、`getMemorySection`、`saveMemory` 三处若各写一遍
 * `!== false`，改语义时必然漏一处 —— 那会变成"提示词里有记忆、但工具说已关闭"。
 */
export function memoryEnabledIn(rt: RuntimeConfig): boolean {
  return rt.memoryEnabled !== false;
}

/**
 * 连接级运行状态（P0-4 下沉）。
 *
 * capabilities / approvalTtlMs / 模型配置原先定义在**服务实例**作用域，而 daemon 可被同一
 * 工作区的多个 VSCode 窗口复用（auto 探测复用 .codehelm/daemon.json）——最后一个 initialize 会
 * 整体覆盖所有人，导致 A 窗口声明的 allowedTools 白名单被 B 窗口的空配置冲掉，安全语义被
 * 跨窗口静默污染。现改为每个 WebSocket 连接各持一份，互不影响。
 */
export interface ConnectionRuntime {
  capabilities: NormalizedCapabilities;
  approvalTtlMs: number;
  runtime: RuntimeConfig;
}

/**
 * Agent 实现决策：模式 + （mock 时）成因。
 *
 * 成因必须显式回报给前端，否则"没配 Key → 静默降级成 mock"用户无法察觉
 * （他会以为关键字模拟循环的回复是真模型的回答）。见 `InitializeResult.agentReason`。
 */
export interface AgentDecision {
  mode: 'mock' | 'real';
  reason?: 'no-api-key' | 'forced-mock';
}

/**
 * 解析最终生效的 Agent 实现：显式 real/mock 优先；
 * auto 时有 apiKey 或指向本机回环模型服务（如 Ollama）即进入真实模型模式。
 */
export function resolveAgentDecision(rt: RuntimeConfig): AgentDecision {
  if (rt.agent === 'real') return { mode: 'real' };
  if (rt.agent === 'mock') return { mode: 'mock', reason: 'forced-mock' };
  if (rt.apiKey || isLoopbackBaseUrl(rt.baseURL)) return { mode: 'real' };
  return { mode: 'mock', reason: 'no-api-key' };
}

/** 只需要模式时的便捷入口（与 resolveAgentDecision 同源，不会漂移）。 */
export function resolveAgentMode(rt: RuntimeConfig): 'mock' | 'real' {
  return resolveAgentDecision(rt).mode;
}

/** 连接级运行状态初值：以 CLI 参数为缺省，等待该连接的 initialize 覆盖。 */
export function createConnectionRuntime(opts: DaemonServerOptions): ConnectionRuntime {
  return {
    capabilities: defaultCapabilities(),
    approvalTtlMs: DEFAULT_APPROVAL_TTL_MS,
    runtime: {
      apiKey: opts.apiKey ?? '',
      preset: opts.preset,
      baseURL: '',
      model: '',
      agent: opts.agent ?? 'auto',
      provider: opts.provider ?? 'auto',
    },
  };
}

/** 轻量探测目录是否为 Git 仓库根目录（普通仓库 `.git/HEAD` 或关联工作树 `.git` 文件），避免启动时拉起子进程。 */
function hasGitRepoRoot(dir: string): boolean {
  try {
    const dotGit = path.join(dir, '.git');
    const st = fs.statSync(dotGit);
    if (st.isFile()) return true;
    if (st.isDirectory()) return fs.existsSync(path.join(dotGit, 'HEAD'));
    return false;
  } catch {
    return false;
  }
}

export async function startDaemonServer(opts: DaemonServerOptions): Promise<DaemonServerHandle> {
  // 根列表只在这一处归一：下游各取所需 —— 存储拿主根，边界判定拿全部根。
  // 空数组按"未声明"处理，避免一个坏输入把整个 daemon 的读写全部判成越界。
  let primaryRoot = opts.workspaceRoot;
  const roots = opts.workspaceRoots?.length ? [...opts.workspaceRoots] : [opts.workspaceRoot];
  const sessions = new SessionManager(opts.workspaceRoot);
  const trajectoryStore = new TrajectoryStore(
    path.join(opts.workspaceRoot, '.codehelm', 'trajectory'),
  );
  // B1 信任记忆：免审批白名单，持久化于 <workspace>/.codehelm/trust.json（0600，用户可审阅/删除）
  const trustStore = new TrustStore({
    file: path.join(opts.workspaceRoot, '.codehelm', 'trust.json'),
  });
  // 长期记忆：跨会话保留的用户偏好，持久化于 <workspace>/.codehelm/memory.json（0600，原子写）
  const memoryStore = new MemoryStore({
    file: path.join(opts.workspaceRoot, '.codehelm', 'memory.json'),
  });
  // P2-6 会话级事务回滚：影子快照落在 <workspace>/.codehelm/snapshots/<会话>/（0700 / 0600）
  const snapshots = new SessionSnapshotStore({
    root: path.join(opts.workspaceRoot, '.codehelm', 'snapshots'),
    workspaceRoot: opts.workspaceRoot,
    // 还原时也要认全部根，否则第二个文件夹的文件会被判越界、在回滚报告里显示成 failed
    workspaceRoots: roots,
  });
  // Spec 001：轻量代码库索引器（进程内增量缓存，多根共享）
  const repoMapIndex = new RepoMapIndex(roots);
  // Spec 002：Git Worktree 任务隔离管理器（注册表落于主根 .codehelm/worktrees/registry.json）
  const worktreeManager = new WorktreeManager({
    workspaceRoot: opts.workspaceRoot,
    workspaceRoots: roots,
  });
  // P3.5+ 命令沙箱：检测 OS 级后端（Linux bwrap），不可用则应用层兜底；降级原因经 warnings 披露
  const { sandbox, warnings } = detectSandbox(roots);
  if (warnings.length > 0) console.warn(`[codehelm-daemon] 命令沙箱：${warnings.join('；')}`);

  // Spec 007：挂载真实服务注册表，将 Daemon 核心运行时服务与扩展槽纳入统一快照和生命周期管理
  const serviceRegistry = opts.serviceRegistry ?? new ServiceRegistry();
  const gitRepoRoot = hasGitRepoRoot(opts.workspaceRoot);
  const worktreeReady = roots.length === 1 && gitRepoRoot;
  serviceRegistry.registerService('sessions', sessions, {
    kind: 'core',
    description: '会话状态机与多会话并发管理',
    status: 'ready',
  });
  serviceRegistry.registerService(
    'trajectory',
    trajectoryStore,
    {
      kind: 'core',
      description: '持久化执行轨迹与脱敏缓冲',
      status: 'ready',
    },
    () => {
      trajectoryStore.close();
    },
  );
  serviceRegistry.registerService('trust', trustStore, {
    kind: 'core',
    description: '命令审批信任记忆白名单',
    status: 'ready',
  });
  serviceRegistry.registerService('memory', memoryStore, {
    kind: 'core',
    description: '跨会话长期记忆存储',
    status: 'ready',
  });
  serviceRegistry.registerService('snapshots', snapshots, {
    kind: 'core',
    description: '会话级影子快照与事务回滚',
    status: 'ready',
  });
  serviceRegistry.registerService('repoMap', repoMapIndex, {
    kind: 'core',
    description: '轻量代码库索引与符号地图',
    status: 'ready',
  });
  serviceRegistry.registerService('worktree', worktreeManager, {
    kind: 'core',
    description: 'Git Worktree 会话隔离管理器',
    status: worktreeReady ? 'ready' : 'disabled',
    meta: { multiRoot: roots.length > 1, gitRepoRoot },
  });
  serviceRegistry.registerService('sandbox', sandbox, {
    kind: 'core',
    description: '命令执行沙箱',
    status: warnings.length === 0 ? 'ready' : 'degraded',
    meta: { mode: sandbox.kind, warnings },
  });
  // Spec 008：自动装配工作区声明式钩子（.codehelm/hooks.json，fail-closed 安全校验）
  function reloadDeclarativeHooks() {
    const loaded = registerDeclarativeHooks(serviceRegistry, primaryRoot, { sandbox });
    if (loaded.warnings.length > 0) {
      console.warn(`[codehelm-daemon] 声明式钩子：${loaded.warnings.join('；')}`);
    }
    return loaded;
  }
  reloadDeclarativeHooks();

  /**
   * 依据连接级运行时配置创建真实模型（auto 切换 + 集成假模型）。
   *
   * 真实模型统一套一层「瞬时失败自动重试」：一次网络抖动或 429 不该让整场会话直接中断
   * （实测会话失败中两次在 ~110ms 内返回、19 秒后同一请求即成功）。假模型不套：确定性、无网络。
   */
  function createModel(rt: RuntimeConfig): ChatModel {
    if (opts.fakeModel) return createKeywordFakeModel();
    return withRetry(
      createProviderModel({
        provider: rt.provider,
        baseURL: rt.baseURL || undefined,
        apiKey: rt.apiKey,
        model: rt.model || undefined,
      }),
    );
  }

  const server = http.createServer((_req, res) => {
    // 非升级（非 WebSocket）请求一律拒绝，且**不回任何可识别内容**。
    //
    // 此前这里对任意 GET 都回 `200 CodeHelm daemon (reference implementation)` —— 等于给了本机
    // 任意进程一个"这个端口上跑着 CodeHelm daemon、版本几何"的确认信号（端口探测/指纹识别）。
    // 该端口只为 WS 升级存在，没有任何合法的普通 HTTP 用途，故直接 404 + 空正文：
    // 用 404 而非 426 是有意的 —— 426 会带上 `Upgrade: websocket`，仍然确认了"这是个 WS 端点"，
    // 而这里要的正是"什么都别泄露"。
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
    res.end();
  });

  const wss = new WebSocketServer({
    server,
    host: '127.0.0.1',
    verifyClient: (info: { origin: string; req: http.IncomingMessage }) => {
      // 判定本身抽到 serverGuards.verifyHandshake（P1-17）：那里能离线穷举 token/Origin 边界，
      // 这里只负责把 ws 给的两处来源摘成 HandshakeInfo（origin 缺失时回落请求头）。
      const hs: HandshakeInfo = {
        authorization: info.req.headers.authorization,
        origin: info.origin ?? info.req.headers.origin,
      };
      return verifyHandshake(hs, opts.token);
    },
  });

  interface Connection extends ConnectionRuntime {
    ws: WebSocket;
    /** 当前默认会话 id（session.send 未指定时使用） */
    currentSessionId: string;
    /**
     * P0-1 脏文档覆盖层：客户端推来的「编辑器未保存缓冲区」快照。
     * 连接级（与 capabilities 同理）：daemon 可能被多个窗口复用，各窗口打开的文档集合不同，
     * 覆盖层必须随连接隔离，否则 A 窗口的未保存内容会污染 B 窗口的读取结果。
     */
    dirty: DirtyOverlay;
    notify(method: string, params: unknown): void;
  }

  const connections = new Set<Connection>();

  wss.on('connection', (ws: WebSocket) => {
    const conn: Connection = {
      ...createConnectionRuntime(opts),
      ws,
      currentSessionId: '',
      dirty: new DirtyOverlay(),
      notify(method, params) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ jsonrpc: '2.0', method, params }));
        }
      },
    };

    connections.add(conn);

    ws.on('message', (data: RawData) => {
      let msg: unknown;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        sendError(ws, null, ERROR_CODES.ParseError, 'Parse error');
        return;
      }
      handleMessage(conn, msg);
    });

    ws.on('close', () => {
      connections.delete(conn);
    });
  });

  /** 把会话的事件投递绑定到当前连接（resume 时覆盖旧连接）。 */
  function attach(conn: Connection, session: Session): void {
    session.deliver = (method, params) => conn.notify(method, params);
    conn.currentSessionId = session.id;
  }

  /**
   * 校验目标路径位于工作区（canonical：解析符号链接/联结）且位于**该连接**声明的 allowedDirs 内。
   * capabilities 为连接级（P0-4），因此必须由调用方传入，不可读实例状态。
   */
  function resolvePath(
    caps: NormalizedCapabilities,
    target: string,
  ): { resolved: string } | { error: string } {
    // 双重约束（工作区 + allowedDirs）抽到 serverGuards.resolvePathWithin（P1-17），
    // 此处只注入本实例的根列表：工作区边界是多根，allowedDirs 收窄与根的个数无关
    return resolvePathWithin(roots, caps.allowedDirs, target);
  }

  /**
   * P0-1：读取「用户实际看到的内容」——脏文档覆盖层优先，未命中回落磁盘。
   *
   * `resolved` 必须是 canonical 路径（resolvePath / resolveTarget 的产物），否则覆盖层查不到：
   * 覆盖层的键与护栏产出的 canonical 路径同源（都过 `pathKey`）。
   *
   * 内容一律按 `maxBytes`（字节）截断后返回，且**磁盘侧只读前缀**（`readTextCapped`）：
   * 旧实现是整份 `readFileSync` 再截断，几百 MB 的文件会先被完整读进 V8 堆 —— 一次 file.read
   * 就足以把 daemon 打到 OOM。覆盖层本来就是内存里的字符串，按字符截断即可，无需再限制。
   *
   * `dirty` 的含义严格限定为「**内容取自覆盖层**」；`size` 是文件真实字节数（截断前）。
   */
  function readEffective(
    conn: Connection,
    resolved: string,
    maxBytes: number,
  ): { content: string; truncated: boolean; size: number; dirty: boolean } | undefined {
    const overlay = conn.dirty.get(resolved);
    if (overlay !== undefined) {
      const truncated = overlay.length > maxBytes;
      return {
        content: truncated ? overlay.slice(0, maxBytes) : overlay,
        truncated,
        size: Buffer.byteLength(overlay, 'utf8'),
        dirty: true,
      };
    }
    try {
      const read = readTextCapped(resolved, maxBytes);
      return { content: read.content, truncated: read.truncated, size: read.size, dirty: false };
    } catch {
      return undefined;
    }
  }

  function handleMessage(conn: Connection, msg: unknown): void {
    if (isJsonRpcRequest(msg)) {
      void handleRequest(conn, msg);
    } else if (isJsonRpcNotification(msg)) {
      handleNotification(conn, msg);
    } else {
      const maybeId = (msg as { id?: number | string } | null)?.id;
      sendError(conn.ws, maybeId ?? null, ERROR_CODES.InvalidRequest, 'Invalid Request');
    }
  }

  async function handleRequest(conn: Connection, req: JsonRpcRequest): Promise<void> {
    try {
      switch (req.method) {
        case METHODS.Initialize: {
          const p = req.params as InitializeParams;
          if (!p || !p.workspaceRoot) {
            sendError(conn.ws, req.id, ERROR_CODES.InvalidParams, 'initialize 需要 workspaceRoot');
            return;
          }
          // 声明与启动参数不一致只告警（见 serverGuards.rootDeclarationWarning）：
          // 同一路径可能被写成另一种形式，硬拒会把正常连接打断；边界始终以启动参数为准
          const rootWarn = rootDeclarationWarning(p, roots);
          if (rootWarn) console.warn(`[codehelm-daemon] ${rootWarn}`);
          // 能力分级：**本连接**声明、本连接执行（P0-4：不再污染其他窗口/连接）。
          // 收敛（字段类型校验 + TTL 钳制）在 serverGuards.normalizeDeclaration，见 P1-17。
          const decl = normalizeDeclaration(p.capabilities);
          conn.capabilities = decl.capabilities;
          // 挂起项超时（审批 / 计划 / 补丁）：仅客户端**显式声明**时才覆盖，否则保持现状
          if (decl.approvalTtlMs !== null) conn.approvalTtlMs = decl.approvalTtlMs;
          // 模型配置合并（CLI 缺省 < initialize 顶层 apiKey/preset < initialize.model）
          const rt = conn.runtime;
          if (p.apiKey) rt.apiKey = p.apiKey;
          if (p.preset) rt.preset = p.preset;
          if (p.model?.apiKey) rt.apiKey = p.model.apiKey;
          if (p.model?.baseURL) rt.baseURL = p.model.baseURL;
          if (p.model?.model) rt.model = p.model.model;
          if (p.model?.agent) rt.agent = p.model.agent;
          if (p.model?.provider) rt.provider = p.model.provider;
          if (p.model?.idleTimeoutMs !== undefined) rt.idleTimeoutMs = p.model.idleTimeoutMs;
          // Agent 循环预算（P2-2）：区间合法性在扩展侧写入配置时就已收敛，这里只做透传
          if (p.model?.maxToolRounds !== undefined) rt.maxToolRounds = p.model.maxToolRounds;
          if (p.model?.maxContextTokens !== undefined)
            rt.maxContextTokens = p.model.maxContextTokens;
          if (typeof p.model?.repoMapEnabled === 'boolean') {
            rt.repoMapEnabled = p.model.repoMapEnabled;
          }
          if (
            p.model?.compactionMode === 'auto' ||
            p.model?.compactionMode === 'deterministic' ||
            p.model?.compactionMode === 'off'
          ) {
            rt.compactionMode = p.model.compactionMode;
          }
          // 批次 11-2：写入类连续失败阈值。扩展侧写入时已钳制，这里再钳到 [1,20] ——
          // daemon 是安全边界，不采信"上游已经校验过"（协议允许任意客户端接入）。
          if (
            p.model?.maxWriteFailures !== undefined &&
            Number.isFinite(p.model.maxWriteFailures)
          ) {
            rt.maxWriteFailures = Math.min(20, Math.max(1, Math.floor(p.model.maxWriteFailures)));
          }
          // 单轮工具调用上限：同样在 daemon 侧再钳一次（协议对任意客户端开放）。
          // 下限 1：配成 0 等于"一个工具都不许用"，那是误配而不是意图。
          if (
            p.model?.maxToolCallsPerRound !== undefined &&
            Number.isFinite(p.model.maxToolCallsPerRound)
          ) {
            rt.maxToolCallsPerRound = Math.min(
              50,
              Math.max(1, Math.floor(p.model.maxToolCallsPerRound)),
            );
          }
          // 累计 token 预算：`<= 0` 是**显式的关闭意图**，必须原样保留，不能被钳成最小值 ——
          // 否则用户关不掉这道闸门，只能被迫接受一个自己没选的数。
          if (
            p.model?.maxSessionTokens !== undefined &&
            Number.isFinite(p.model.maxSessionTokens)
          ) {
            const wanted = Math.floor(p.model.maxSessionTokens);
            rt.maxSessionTokens = wanted <= 0 ? 0 : Math.min(50_000_000, wanted);
          }
          // 采样参数（批次 2）：undefined 一律视为"用户没配" —— 温度继续走模型层缺省 0.2，
          // 上限继续不发送；只有显式配置才改变请求体。
          if (p.model?.temperature !== undefined) rt.temperature = p.model.temperature;
          if (p.model?.maxTokens !== undefined) rt.maxTokens = p.model.maxTokens;
          // 长期记忆：只认**显式**声明。undefined 一律保持现状（缺省开启）——
          // 把"客户端没提"当成"要关闭"会让记忆在旧客户端上静默失效。
          if (p.memoryEnabled !== undefined) rt.memoryEnabled = !!p.memoryEnabled;
          const session = sessions.create();
          attach(conn, session);
          // 显式回报「为什么是 mock」，让前端能提示"演示模式"而不是静默降级
          const decision = resolveAgentDecision(rt);
          const result: InitializeResult = {
            daemonVersion: VSD_CODEHELM_VERSION,
            buildId: readBuildId(),
            // 自报 pid：扩展侧回收陈旧 daemon 时据此确认"要杀的就是这个进程"，不必读命令行
            pid: process.pid,
            protocolVersion: '1.0',
            capabilities: {
              streaming: true,
              approvals: true,
              filePatches: true,
              sessions: true,
              trajectory: true,
              resume: true,
              fileRead: true,
              rollback: true,
              plan: true,
              image: true,
              memory: true,
              worktree: true,
            },
            sessionId: session.id,
            agent: decision.mode,
            agentReason: decision.reason,
          };
          sendResult(conn.ws, req.id, result);
          return;
        }
        case METHODS.SessionCreate: {
          const p = req.params as SessionCreateParams | undefined;
          const session = sessions.create();
          if (p?.worktree) {
            try {
              const wt = await worktreeManager.createForSession(session.id, {
                allowedDirs: conn.capabilities.allowedDirs,
              });
              session.setWorktree(wt);
              trajectoryStore.append(session.id, {
                sessionId: session.id,
                step: session.nextStep(),
                kind: 'system',
                detail: `已创建 Git Worktree 隔离工作树：分支 ${wt.branch}（基线 ${wt.baseCommit.slice(0, 8)}）`,
                ts: Date.now(),
              });
              trajectoryStore.flush();
            } catch (err) {
              sessions.delete(session.id);
              const code = err instanceof WorktreeError ? err.code : ERROR_CODES.InternalError;
              const msg = err instanceof Error ? err.message : String(err);
              sendError(conn.ws, req.id, code, msg);
              return;
            }
          }
          attach(conn, session);
          const wt = session.getWorktree();
          sendResult(conn.ws, req.id, { sessionId: session.id, ...(wt ? { worktree: wt } : {}) });
          return;
        }
        case METHODS.SessionSend: {
          const p = req.params as SessionSendParams;
          if (!p || typeof p.prompt !== 'string') {
            sendError(conn.ws, req.id, ERROR_CODES.InvalidParams, 'session.send 需要 prompt');
            return;
          }
          const session = sessions.get(p.sessionId ?? conn.currentSessionId);
          if (!session) {
            sendError(
              conn.ws,
              req.id,
              ERROR_CODES.NotFound,
              `session 不存在: ${p.sessionId ?? conn.currentSessionId}`,
            );
            return;
          }
          if (!session.canStart()) {
            sendError(
              conn.ws,
              req.id,
              ERROR_CODES.Busy,
              `session ${session.id} 正在运行中，请先取消或等待完成`,
            );
            return;
          }
          const maxConcurrency = conn.capabilities.maxConcurrency;
          if (maxConcurrency > 0 && sessions.runningCount() >= maxConcurrency) {
            sendError(conn.ws, req.id, ERROR_CODES.Busy, `并发会话数已达上限 ${maxConcurrency}`);
            return;
          }
          const activeWt = session.getWorktree();
          const isIsolated =
            !!activeWt && (activeWt.status === 'active' || activeWt.status === 'conflict');
          if (activeWt && !isIsolated) {
            sendError(
              conn.ws,
              req.id,
              ERROR_CODES.InvalidRequest,
              `会话 ${session.id} 绑定的隔离工作树已${activeWt.status === 'merged' ? '合并' : '清理'}，请新建会话继续操作`,
            );
            return;
          }
          const effectiveRoot = isIsolated ? activeWt.path : primaryRoot;
          const effectiveRoots = isIsolated ? [activeWt.path] : roots;
          const effectiveCaps = isIsolated
            ? { allowedTools: conn.capabilities.allowedTools, allowedDirs: [] as string[] }
            : conn.capabilities;
          const effectiveRepoMap = isIsolated ? new RepoMapIndex([activeWt.path]) : repoMapIndex;
          const effectiveSandbox = isIsolated ? detectSandbox([activeWt.path]).sandbox : sandbox;

          session.begin();
          attach(conn, session);
          sendResult(conn.ws, req.id, { sessionId: session.id, accepted: true });

          const ctx: AgentContext = {
            sessionId: session.id,
            workspaceRoot: effectiveRoot,
            workspaceRoots: effectiveRoots,
            capabilities: effectiveCaps,
            notify: (method, params) => {
              // 挂起类事件由 daemon 统一盖章过期时间：TTL 只有一个来源（initialize 声明 / 缺省 60s），
              // 避免 Agent 各自硬编码，同时让 UI 能显示真实倒计时。
              if (
                method === EVENTS.ApprovalRequest ||
                method === EVENTS.FilePatchPending ||
                method === EVENTS.PlanRequest
              ) {
                const p = params as { expiresAt?: number };
                if (p && typeof p === 'object' && p.expiresAt === undefined) {
                  p.expiresAt = Date.now() + conn.approvalTtlMs;
                }
              }
              // 批次 11-3：会话结束时补「本次改动了几个文件」，让回滚能力**可见**。
              if (method === EVENTS.SessionEnded) {
                withChangedFiles(params as { changedFiles?: number }, () =>
                  snapshots.count(session.id),
                );
              }
              session.emit(method, params);
              // 轨迹持久化（P3.4）：仅 trajectory.record 事件落盘（始终保留在主工作区 `.codehelm/trajectory/`）
              if (method === EVENTS.Trajectory) {
                trajectoryStore.append(session.id, params as EventTrajectory);
              }
            },
            waitForUser: (kind, snapshot) => {
              if (kind === 'approval') {
                return session.registerApproval(
                  snapshot as EventApprovalRequest,
                  conn.approvalTtlMs,
                );
              }
              if (kind === 'plan') {
                return session.registerPlan(snapshot as EventPlanRequest, conn.approvalTtlMs);
              }
              return session.registerPatch(snapshot as EventFilePatchPending, conn.approvalTtlMs);
            },
            isCanceled: () => session.isCanceled(),
            // P1-8：步号来自会话而不是模块级全局，多会话并发时迹线步号才连续
            nextStep: () => session.nextStep(),
            onCancel: (fn) => session.onCancel(fn),
            isTrusted: (command) => trustStore.matches(command),
            // v1.1 项目规范：按需读取有效根的 AGENTS.md / .codehelm/rules.md（无文件返回 undefined）
            getProjectRulesSection: () => loadProjectRulesSection(effectiveRoot),
            // v1.2 Spec 001：轻量代码库索引与按需子目录地图（隔离模式锁定于工作树）
            ...(conn.runtime.repoMapEnabled !== false
              ? {
                  getRepoMapSection: (promptText: string, attPaths?: readonly string[]) =>
                    effectiveRepoMap.build({
                      prompt: promptText,
                      attachmentPaths: attPaths,
                      allowedDirs: isIsolated ? [] : conn.capabilities.allowedDirs,
                    }),
                }
              : {}),
            queryRepoMap: (subpath?: string, maxChars?: number) =>
              effectiveRepoMap.build({
                subpath,
                maxChars,
                allowedDirs: isIsolated ? [] : conn.capabilities.allowedDirs,
              }),
            // 长期记忆（跨会话偏好）：只有开启时才注入这两个口子。
            ...(memoryEnabledIn(conn.runtime)
              ? {
                  getMemorySection: () => memoryStore.section(),
                  saveMemory: (text: string) => {
                    const r = memoryStore.add(text);
                    if (!r.ok) return { ok: false, message: r.message };
                    return r.persisted
                      ? { ok: true, message: `已记入长期记忆：${r.entry.text}` }
                      : {
                          ok: true,
                          message: `已在本会话生效，但写入 .codehelm/memory.json 失败，重启后不会保留：${r.entry.text}`,
                        };
                  },
                }
              : {}),
            // P2-7：用户在批准计划时附带的补充意见（透传给执行阶段的指令）
            getPlanNote: () => session.getPlanNote(),
            getPatchContent: (patchId) => session.getPatchContent(patchId),
            readFile: async (target, maxBytes) => {
              const cap = Math.min(maxBytes ?? MAX_READ_BYTES, MAX_RANGE_FILE_BYTES);
              if (isIsolated) {
                const r = resolvePathWithin([activeWt.path], [], target);
                if ('error' in r) return undefined;
                try {
                  const read = readTextCapped(r.resolved, cap);
                  return read.truncated ? read.content + '\n…[truncated]' : read.content;
                } catch {
                  return undefined;
                }
              }
              const r = resolvePath(conn.capabilities, target);
              if ('error' in r) return undefined;
              const eff = readEffective(conn, r.resolved, cap);
              if (!eff) return undefined;
              return eff.truncated ? eff.content + '\n…[truncated]' : eff.content;
            },
            // P0-1：隔离模式下屏蔽主工作区脏缓冲（仅工作树路径自身匹配时生效）
            isDirty: (target) => {
              if (isIsolated) {
                const r = resolvePathWithin([activeWt.path], [], target);
                return 'error' in r ? false : conn.dirty.has(r.resolved);
              }
              const r = resolvePath(conn.capabilities, target);
              return 'error' in r ? false : conn.dirty.has(r.resolved);
            },
            // P0-1：本补丁是否已由客户端应用到编辑器缓冲区（为 true 时 agent 不写盘）
            isPatchAppliedInEditor: (patchId) => session.getPatchApplyInEditor(patchId),
            // P2-6 会话回滚：改动发生**之前**留一份影子快照（改动前内容首写优先、写入指纹末次覆盖、不抛）
            recordSnapshot: (resolvedPath, originalContent, writtenContent) =>
              snapshots.record(session.id, resolvedPath, originalContent, writtenContent),
          };
          // P3.6：auto 切换 —— 有 apiKey（或显式 real）走真实模型，否则回退内置模拟
          const agentMode = resolveAgentMode(conn.runtime);
          if (agentMode === 'real') {
            const model = createModel(conn.runtime);
            const agentConfig: RealAgentConfig = {
              model,
              sandbox: effectiveSandbox,
              serviceRegistry,
              idleTimeoutMs: conn.runtime.idleTimeoutMs,
              // P2-2：轮次与上下文预算来自连接级运行时配置（扩展经 initialize 下发）；
              // 未配置时留 undefined，由 realAgent 用协议缺省兜底。
              maxToolRounds: conn.runtime.maxToolRounds,
              maxContextTokens: conn.runtime.maxContextTokens,
              compactionMode: conn.runtime.compactionMode,
              maxWriteFailures: conn.runtime.maxWriteFailures,
              maxToolCallsPerRound: conn.runtime.maxToolCallsPerRound,
              maxSessionTokens: conn.runtime.maxSessionTokens,
              temperature: conn.runtime.temperature,
              maxTokens: conn.runtime.maxTokens,
            };
            void runRealAgent(ctx, p, agentConfig).finally(() => {
              session.end();
              // 会话结束时立即落盘轨迹缓冲（审计完整性，不等定时器）
              trajectoryStore.flush();
            });
          } else {
            void runFakeAgent(ctx, p).finally(() => {
              session.end();
              trajectoryStore.flush();
            });
          }
          return;
        }
        case METHODS.SessionCancel: {
          const p = req.params as { sessionId?: string } | undefined;
          const session = sessions.get(p?.sessionId ?? conn.currentSessionId);
          if (session) {
            session.cancel();
          }
          sendResult(conn.ws, req.id, { canceled: !!session });
          return;
        }
        case METHODS.SessionResume: {
          const p = req.params as { sessionId: string };
          const session = sessions.get(p?.sessionId ?? '');
          if (!session) {
            sendError(conn.ws, req.id, ERROR_CODES.NotFound, `session 不存在: ${p?.sessionId}`);
            return;
          }
          attach(conn, session);
          const result = session.resume();
          sendResult(conn.ws, req.id, result);
          return;
        }
        case METHODS.SessionRollback: {
          // P2-6：把本次会话改动过的文件还原到会话开始前（影子快照见 sessionSnapshot.ts）
          const p = req.params as SessionRollbackParams | undefined;
          const session = sessions.get(p?.sessionId ?? conn.currentSessionId);
          if (!session) {
            sendError(
              conn.ws,
              req.id,
              ERROR_CODES.NotFound,
              `session 不存在: ${p?.sessionId ?? conn.currentSessionId}`,
            );
            return;
          }
          // 运行中的会话禁止回滚：Agent 正在写文件，与还原并发只会得到"刚还回去又被改掉"的
          // 混乱状态。宁可让用户先取消 / 等这轮结束，也不要执行一次语义不完整的回滚。
          if (!session.canStart()) {
            sendError(
              conn.ws,
              req.id,
              ERROR_CODES.Busy,
              `session ${session.id} 正在运行中，请先取消或等待本轮结束后再回滚`,
            );
            return;
          }
          // 脏文档判定走**本连接**的覆盖层（与写盘侧同源）：文件此刻在编辑器里有未保存改动
          // 就一律跳过，绝不覆盖用户正在编辑的内容。
          const result: SessionRollbackResult = snapshots.restore(
            session.id,
            (resolved) => conn.dirty.has(resolved),
            session.getWorktree()?.path,
          );
          console.log(
            `[rollback] 会话 ${session.id}：还原 ${result.restored.length}、删除 ${result.deleted.length}、` +
              `脏跳过 ${result.skippedDirty.length}、内容已变 ${result.changedAfter.length}、` +
              `不可还原 ${result.unrestorable.length}、失败 ${result.failed.length}` +
              `${result.unrecorded > 0 ? `、未记录 ${result.unrecorded}` : ''}`,
          );
          sendResult(conn.ws, req.id, result);
          return;
        }
        case METHODS.ApprovalRespond: {
          const p = req.params as {
            sessionId?: string;
            approvalId: string;
            approved: boolean;
            trust?: boolean;
          };
          const session = sessions.get(p?.sessionId ?? conn.currentSessionId);
          if (!session) {
            sendError(conn.ws, req.id, ERROR_CODES.NotFound, 'session 不存在');
            return;
          }
          // B1 信任记忆：批准并记住 -> 先把命令纳入白名单，再完成审批
          if (p?.trust && p?.approved) {
            const input = session.getPendingApprovalInput();
            const command = String(input?.command ?? input?.cmd ?? '').trim();
            if (command) {
              trustStore.add(command);
              console.log(`[trust] 审批通过并记住了命令规则：${command}`);
            }
          }
          const r = session.respondApproval(p?.approvalId ?? '', !!p?.approved);
          // 挂起项失败码映射集中在 serverGuards.pendingRespondError（P1-17）
          const approvalErr = pendingRespondError('approval', r, p?.approvalId ?? '');
          if (approvalErr) {
            sendError(conn.ws, req.id, approvalErr.code, approvalErr.message);
            return;
          }
          sendResult(conn.ws, req.id, { ok: true });
          return;
        }
        case METHODS.PlanRespond: {
          const p = req.params as PlanRespondParams | undefined;
          const session = sessions.get(p?.sessionId ?? conn.currentSessionId);
          if (!session) {
            sendError(conn.ws, req.id, ERROR_CODES.NotFound, 'session 不存在');
            return;
          }
          const r = session.respondPlan(p?.planId ?? '', !!p?.approved, p?.note);
          const planErr = pendingRespondError('plan', r, p?.planId ?? '');
          if (planErr) {
            sendError(conn.ws, req.id, planErr.code, planErr.message);
            return;
          }
          sendResult(conn.ws, req.id, { ok: true });
          return;
        }
        case METHODS.TrustList: {
          sendResult(conn.ws, req.id, { rules: trustStore.list() });
          return;
        }
        case METHODS.TrustClear: {
          trustStore.clear();
          console.log('[trust] 信任规则已全部清空');
          sendResult(conn.ws, req.id, { ok: true });
          return;
        }
        case METHODS.MemoryList: {
          sendResult(conn.ws, req.id, { entries: memoryStore.list() });
          return;
        }
        case METHODS.MemoryUpdate: {
          const p = req.params as { id?: string; text?: unknown };
          const id = String(p?.id ?? '');
          if (!id) {
            sendError(conn.ws, req.id, ERROR_CODES.InvalidParams, 'memory.update 需要 id');
            return;
          }
          const r = memoryStore.update(id, String(p?.text ?? ''));
          if (!r.ok) {
            // id 不存在是「另一个窗口已删」这种正常竞态，与内容不合法（空 / 撞重复）分开报
            const code = r.reason === 'notFound' ? ERROR_CODES.NotFound : ERROR_CODES.InvalidParams;
            sendError(conn.ws, req.id, code, r.message);
            return;
          }
          // 只记 id、不记正文：记忆里常是项目内部约定，日志不必留档
          console.log(`[memory] 已改写一条长期记忆（${id}）`);
          if (!r.persisted) {
            console.warn(`[memory] 改写未能落盘，重启后不会保留（${id}）`);
          }
          sendResult(conn.ws, req.id, { ok: true, entry: r.entry, persisted: r.persisted });
          return;
        }
        case METHODS.MemoryDelete: {
          const p = req.params as { id?: string };
          const id = String(p?.id ?? '');
          if (!id) {
            sendError(conn.ws, req.id, ERROR_CODES.InvalidParams, 'memory.delete 需要 id');
            return;
          }
          const deleted = memoryStore.remove(id);
          // 只记 id、不记正文：记忆里常是项目内部约定，日志不必留档
          if (deleted) console.log(`[memory] 已删除一条长期记忆（${id}）`);
          sendResult(conn.ws, req.id, { ok: true, deleted });
          return;
        }
        case METHODS.MemoryClear: {
          memoryStore.clear();
          console.log('[memory] 长期记忆已全部清空');
          sendResult(conn.ws, req.id, { ok: true });
          return;
        }
        case METHODS.TrajectoryList: {
          // C3：以协议回放持久化轨迹（脱敏、已落盘），替代直接读 .codehelm/trajectory/*.jsonl
          const p = req.params as { sessionId?: string };
          const records = p?.sessionId ? trajectoryStore.read(p.sessionId) : [];
          sendResult(conn.ws, req.id, { records });
          return;
        }
        case METHODS.ModelUpdate: {
          const p = req.params as
            | {
                model?: unknown;
                apiKey?: unknown;
                baseURL?: unknown;
                provider?: unknown;
                temperature?: unknown;
                maxToolRounds?: unknown;
              }
            | undefined;
          const model = typeof p?.model === 'string' ? p.model.trim() : '';
          if (!model) {
            sendError(conn.ws, req.id, ERROR_CODES.InvalidParams, 'model.update 需要非空 model');
            return;
          }
          conn.runtime.model = model;
          if (typeof p?.apiKey === 'string') conn.runtime.apiKey = p.apiKey.trim();
          if (typeof p?.baseURL === 'string') conn.runtime.baseURL = p.baseURL.trim();
          if (p?.provider === 'openai' || p?.provider === 'anthropic' || p?.provider === 'auto') {
            conn.runtime.provider = p.provider;
          }
          if (typeof p?.temperature === 'number' && Number.isFinite(p.temperature)) {
            conn.runtime.temperature = Math.min(2, Math.max(0, p.temperature));
          }
          if (typeof p?.maxToolRounds === 'number' && Number.isFinite(p.maxToolRounds)) {
            conn.runtime.maxToolRounds = Math.min(50, Math.max(1, Math.round(p.maxToolRounds)));
          }
          const decision = resolveAgentDecision(conn.runtime);
          sendResult(conn.ws, req.id, {
            model: conn.runtime.model,
            agent: decision.mode,
            agentReason: decision.reason,
          });
          return;
        }
        case METHODS.FilePatchRespond: {
          const p = req.params as {
            sessionId?: string;
            patchId: string;
            accept: boolean;
            content?: string;
            applyInEditor?: boolean;
          };
          const session = sessions.get(p?.sessionId ?? conn.currentSessionId);
          if (!session) {
            sendError(conn.ws, req.id, ERROR_CODES.NotFound, 'session 不存在');
            return;
          }
          // P0-1：applyInEditor = 客户端已把改动写进编辑器缓冲区，agent 侧据此跳过落盘
          const r = session.respondPatch(
            p?.patchId ?? '',
            !!p?.accept,
            p?.content,
            !!p?.applyInEditor,
          );
          const patchErr = pendingRespondError('patch', r, p?.patchId ?? '');
          if (patchErr) {
            sendError(conn.ws, req.id, patchErr.code, patchErr.message);
            return;
          }
          sendResult(conn.ws, req.id, { ok: true });
          return;
        }
        case METHODS.WorktreeList: {
          const worktrees = await worktreeManager.listWorktrees(sessions.ids());
          sendResult(conn.ws, req.id, { worktrees });
          return;
        }
        case METHODS.WorktreeDiff: {
          const p = req.params as WorktreeDiffParams | undefined;
          const sid = p?.sessionId ?? conn.currentSessionId;
          const session = sessions.get(sid);
          if (session && !session.canStart()) {
            sendError(
              conn.ws,
              req.id,
              ERROR_CODES.Busy,
              `session ${session.id} 正在运行中，请先等待本轮结束后再查看工作树差异`,
            );
            return;
          }
          try {
            const diff = await worktreeManager.diffSession(sid);
            sendResult(conn.ws, req.id, diff);
          } catch (err) {
            const code = err instanceof WorktreeError ? err.code : ERROR_CODES.InternalError;
            sendError(conn.ws, req.id, code, err instanceof Error ? err.message : String(err));
          }
          return;
        }
        case METHODS.WorktreeMerge: {
          const p = req.params as WorktreeMergeParams | undefined;
          const sid = p?.sessionId ?? conn.currentSessionId;
          const session = sessions.get(sid);
          if (session && !session.canStart()) {
            sendError(
              conn.ws,
              req.id,
              ERROR_CODES.Busy,
              `session ${session.id} 正在运行中，请先取消或等待本轮结束后再合并`,
            );
            return;
          }
          // 提取位于主工作区内（排除 .codehelm/worktrees/ 内部文件）的未保存脏文档路径
          const wtPrefix = path
            .resolve(opts.workspaceRoot, '.codehelm', 'worktrees')
            .replace(/\\/g, '/')
            .toLowerCase();
          const dirtyPrimaryFiles = conn.dirty.paths().filter((dirtyPath) => {
            const norm = dirtyPath.replace(/\\/g, '/').toLowerCase();
            return !norm.startsWith(wtPrefix + '/') && norm !== wtPrefix;
          });
          try {
            const mergeRes = await worktreeManager.mergeSession(sid, {
              strategy: p?.strategy,
              cleanup: p?.cleanup,
              dirtyPrimaryFiles,
            });
            const updatedWt = worktreeManager.get(sid);
            if (session && updatedWt) {
              session.setWorktree(updatedWt);
            }
            trajectoryStore.append(sid, {
              sessionId: sid,
              step: session?.nextStep() ?? 1,
              kind: 'system',
              detail: mergeRes.ok
                ? `Worktree 合并成功（${mergeRes.strategy}）：${mergeRes.message}`
                : `Worktree 合并未完成：${mergeRes.message}`,
              ts: Date.now(),
            });
            trajectoryStore.flush();
            sendResult(conn.ws, req.id, mergeRes);
          } catch (err) {
            const code = err instanceof WorktreeError ? err.code : ERROR_CODES.InternalError;
            sendError(conn.ws, req.id, code, err instanceof Error ? err.message : String(err));
          }
          return;
        }
        case METHODS.WorktreeDiscard: {
          const p = req.params as WorktreeDiscardParams | undefined;
          const sid = p?.sessionId ?? conn.currentSessionId;
          const session = sessions.get(sid);
          if (session && !session.canStart()) {
            sendError(
              conn.ws,
              req.id,
              ERROR_CODES.Busy,
              `session ${session.id} 正在运行中，请先取消或等待本轮结束后再丢弃`,
            );
            return;
          }
          try {
            const discardRes = await worktreeManager.discardSession(sid);
            if (session) session.setWorktree(null);
            trajectoryStore.append(sid, {
              sessionId: sid,
              step: session?.nextStep() ?? 1,
              kind: 'system',
              detail: discardRes.message,
              ts: Date.now(),
            });
            trajectoryStore.flush();
            sendResult(conn.ws, req.id, discardRes);
          } catch (err) {
            const code = err instanceof WorktreeError ? err.code : ERROR_CODES.InternalError;
            sendError(conn.ws, req.id, code, err instanceof Error ? err.message : String(err));
          }
          return;
        }
        case METHODS.FileRead: {
          const p = req.params as { path: string; maxBytes?: number };
          const target = p?.path ?? '';
          const r = resolvePath(conn.capabilities, target);
          let resolvedTarget: string | undefined;
          if (!('error' in r)) {
            resolvedTarget = r.resolved;
          } else if (conn.capabilities.allowedDirs.length === 0) {
            resolvedTarget = worktreeManager.resolveInManagedWorktree(target);
          }
          if (!resolvedTarget) {
            sendError(
              conn.ws,
              req.id,
              ERROR_CODES.PathOutsideWorkspace,
              'error' in r ? r.error : '路径越界',
            );
            return;
          }
          try {
            // 上限由客户端指定，但不得突破硬上限（否则"读一个大文件"就等价于"整份读进内存"）
            const cap = Math.min(p.maxBytes ?? MAX_READ_BYTES, MAX_RANGE_FILE_BYTES);
            // P0-1：脏文档优先——用户未保存时的磁盘内容已过期，读到旧版本会让 Agent 误判
            const eff = readEffective(conn, resolvedTarget, cap);
            if (!eff) throw new Error('文件不存在或不可读');
            sendResult(conn.ws, req.id, {
              content: eff.content,
              truncated: eff.truncated,
              size: eff.size,
              dirty: eff.dirty,
            });
          } catch (e) {
            sendError(
              conn.ws,
              req.id,
              ERROR_CODES.InternalError,
              `读取失败: ${e instanceof Error ? e.message : String(e)}`,
            );
          }
          return;
        }
        case METHODS.WorkspaceSyncDirty: {
          // P0-1：客户端推来「当前全部脏文档」全量快照，整体替换本连接的覆盖层
          const p = req.params as WorkspaceSyncDirtyParams | undefined;
          const count = conn.dirty.replace(p?.files ?? []);
          sendResult(conn.ws, req.id, { ok: true, count });
          return;
        }
        case METHODS.ServicesList: {
          const result: ServicesListResult = serviceRegistry.snapshot();
          sendResult(conn.ws, req.id, result);
          return;
        }
        case METHODS.HooksReload: {
          const loaded = reloadDeclarativeHooks();
          const result: HooksReloadResult = {
            source: loaded.source ?? null,
            count: loaded.hooks.length,
            hooks: loaded.hooks.map((h) => h.name),
            warnings: loaded.warnings,
          };
          sendResult(conn.ws, req.id, result);
          return;
        }
        case METHODS.Ping:
          sendResult(conn.ws, req.id, { pong: Date.now() });
          return;
        case METHODS.Shutdown:
          sendResult(conn.ws, req.id, { bye: true });
          setTimeout(() => {
            server.close();
          }, 50);
          return;
        default:
          sendError(conn.ws, req.id, ERROR_CODES.MethodNotFound, `Method not found: ${req.method}`);
      }
    } catch (err) {
      sendError(
        conn.ws,
        req.id,
        ERROR_CODES.InternalError,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  function handleNotification(conn: Connection, note: JsonRpcNotification): void {
    // 参考实现暂不需要客户端通知；预留扩展点
    void conn;
    void note;
  }

  function sendResult(ws: WebSocket, id: number | string, result: unknown): void {
    const msg: JsonRpcResponse = { jsonrpc: '2.0', id, result };
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  function sendError(
    ws: WebSocket,
    id: number | string | null,
    code: number,
    message: string,
  ): void {
    const msg: JsonRpcResponse = { jsonrpc: '2.0', id, error: { code, message } };
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  await new Promise<void>((resolve) => {
    server.listen(opts.port ?? 0, '127.0.0.1', () => {
      resolve();
    });
  });

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : (opts.port ?? 0);
  opts.onPort?.(port);

  return {
    port,
    serviceRegistry,
    addWorkspaceRoot: (dir: string) => {
      const resolved = canonicalize(path.resolve(dir));
      const st = fs.statSync(resolved);
      if (!st.isDirectory()) {
        throw new Error(`目标路径不是目录：${dir}`);
      }
      if (!roots.some((r) => canonicalize(r) === resolved)) {
        roots.push(resolved);
      }
      primaryRoot = resolved;
      reloadDeclarativeHooks();
      return resolved;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of connections) {
          c.ws.close();
        }
        wss.close(() => {
          server.close(() => resolve());
        });
        setTimeout(resolve, 500);
      }).finally(async () => {
        // 按注册逆序释放全部运行时服务（含 trajectoryStore.close() 落盘残留缓冲）
        await serviceRegistry.disposeAll();
        // 幂等兜底：若外部覆盖了 trajectory 服务注册项，仍确保审计缓冲落盘
        trajectoryStore.close();
      }),
  };
}

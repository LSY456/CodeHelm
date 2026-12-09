/**
 * 浏览器 ↔ 本地 Daemon 桥接层（Spec 004）。
 *
 * 运行在 Node 进程内（零 vscode 依赖），将单条浏览器 WebSocket 会话桥接到本地
 * CodeHelm Daemon 的 JSON-RPC 2.0 WebSocket，并复用扩展侧的会话历史、项目规范、
 * 图片校验与用量聚合逻辑，使浏览器端与 VSCode Webview 共享同一套消息契约。
 */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { WebSocket, type RawData } from 'ws';
import {
  DEFAULT_MAX_TOOL_ROUNDS,
  ERROR_CODES,
  EVENTS,
  METHODS,
  isJsonRpcNotification,
  isJsonRpcResponse,
  type Attachment,
  type EventApprovalRequest,
  type EventFilePatchPending,
  type EventFilePatchResult,
  type EventMessageDelta,
  type EventPlanRequest,
  type EventSessionEnded,
  type EventSessionStarted,
  type EventTrajectory,
  type InitializeResult,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type MemoryListResult,
  type ModelUpdateResult,
  type SessionCreateResult,
  type SessionResumeResult,
  type SessionRollbackResult,
  type ServicesListResult,
  type HooksReloadResult,
  type TrajectoryListResult,
  type TrustListResult,
  type WorktreeDiffResult,
  type WorktreeDiscardResult,
  type WorktreeInfo,
  type WorktreeListResult,
  type WorktreeMergeResult,
  type WorktreeMergeStrategy,
} from '../../shared/protocol';
import { sanitizeImageAttachments, type ImageAttachmentInput } from '../../shared/imageAttachment';
import { FileMemento, SessionHistoryStore } from '../sessionHistory';
import { loadProjectRulesSection } from './projectRules';
import { emptyUsageSummary, formatTokens, summarizeTrajectory } from '../usageSummary';
import { formatRollbackReport } from '../rollbackReport';
import { assertPathInside, assertPathInsideAny, canonicalize } from './paths';
import {
  evaluateCommandPolicy,
  executeCommand,
  globFiles,
  isDevModeAutoApprovable,
  readTextCapped,
  type CommandRunner,
} from './tools';
import { loadHarnessConfig } from './harnessConfig';
import { loadDeclarativeHooks } from './declarativeHooks';
import { detectVerifyCommands, formatVerifyDigest, type VerifyCheckResult } from './harnessVerify';
import { detectSandbox } from './sandbox';
import { detectModelPreset, getModelPreset } from '../modelPresets';
import {
  buildModelCatalog,
  endpointHostOf,
  isModelCatalogCacheFresh,
  isOfficialDeepSeekEndpoint,
  modelEndpointCandidates,
  normalizeModelBaseUrl,
  shouldAttemptModelFetch,
  type ModelCatalogCache,
  type ModelCatalogMeta,
  type ModelFetchFailure,
  type ModelOption,
} from '../modelCatalog';
import { fetchModelIds } from '../modelCatalogFetch';

const execFileAsync = promisify(execFile);

export type ActiveSessionStatus =
  | 'idle'
  | 'running'
  | 'pending_approval'
  | 'pending_patch'
  | 'pending_plan'
  | 'completed'
  | 'error'
  | 'canceled';

export interface ActiveSessionSummary {
  sessionId: string;
  title: string;
  status: ActiveSessionStatus;
  worktree: WorktreeInfo | null;
  pendingCount: number;
  updatedAt: number;
}

const SESSION_STATE_CHANGE_EVENTS = new Set<string>([
  EVENTS.SessionStarted,
  EVENTS.ApprovalRequest,
  'approval.responded',
  'approval.expired',
  EVENTS.FilePatchPending,
  EVENTS.FilePatchResult,
  EVENTS.PlanRequest,
  'plan.responded',
  'plan.expired',
  EVENTS.SessionEnded,
  EVENTS.Error,
]);

function isActiveSessionStatus(status: ActiveSessionStatus): boolean {
  return (
    status === 'running' ||
    status === 'pending_approval' ||
    status === 'pending_patch' ||
    status === 'pending_plan'
  );
}

function isPendingSessionStatus(status: ActiveSessionStatus): boolean {
  return status === 'pending_approval' || status === 'pending_patch' || status === 'pending_plan';
}

function summarizeSessionTitle(raw: string): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  return cleaned.length > 48 ? `${cleaned.slice(0, 47)}…` : cleaned;
}

export interface WebBridgeConfig {
  apiKey?: string;
  model?: string;
  baseURL?: string;
  provider?: 'auto' | 'openai' | 'anthropic';
  preset?: string;
  maxToolRounds?: number;
  temperature?: number;
  theme?: 'dark' | 'light' | 'system';
}

export interface WebBridgeConfigStore {
  load(): WebBridgeConfig;
  save(patch: Partial<WebBridgeConfig> & { clearApiKey?: boolean }): WebBridgeConfig;
}

export interface WebBridgeOptions {
  daemonPort: number;
  daemonToken: string;
  workspaceRoot: string;
  workspaceRoots?: string[];
  locale?: string;
  configStore?: WebBridgeConfigStore;
  recentWorkspaces?: Array<{ path: string; name: string; lastUsedAt: number }>;
  /** 独立 Web 模式动态添加/切换工作区时回调，用于同步 daemon 根边界与持久化最近列表。 */
  onWorkspaceSelect?: (dir: string) => {
    workspaceRoot: string;
    workspaceRoots: string[];
    recentWorkspaces: Array<{ path: string; name: string; lastUsedAt: number }>;
  };
  /** 覆盖系统文件夹选择弹窗（测试注入用）。 */
  pickWorkspaceDir?: () => Promise<string | null>;
  /** 覆盖工作台一键校验执行器（测试注入用）。 */
  verifyRunner?: CommandRunner;
}

interface BrowserMessage {
  kind?: string;
  prompt?: string;
  planMode?: boolean;
  devMode?: boolean;
  worktree?: boolean;
  images?: ImageAttachmentInput[];
  mentions?: Array<{ kind?: string; label?: string; path?: string; id?: string; detail?: string }>;
  approvalId?: string;
  approved?: boolean;
  trust?: boolean;
  planId?: string;
  note?: string;
  patchId?: string;
  content?: string;
  query?: string;
  sessionId?: string;
  memoryId?: string;
  memoryText?: string;
  strategy?: WorktreeMergeStrategy;
  model?: string;
  dir?: string;
  path?: string;
  checks?: string[];
  format?: 'json' | 'markdown' | string;
  probe?: {
    baseURL?: string;
    apiKey?: string;
    provider?: string;
    currentModel?: string;
  };
  settings?: Partial<WebBridgeConfig> & { clearApiKey?: boolean };
}

const RPC_TIMEOUT_MS = 15_000;
const MAX_MENTION_FILE_BYTES = 200_000;
const MAX_MENTION_RESULTS = 20;
const MAX_FS_LIST_ENTRIES = 300;
const MAX_FS_READ_BYTES = 200_000;
const MAX_FS_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_GIT_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_GIT_DIFF_CHARS = 200_000;
const FS_IGNORED_NAMES = new Set(['.git', 'node_modules', 'dist', 'out', '.codehelm']);
const IMAGE_EXT_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

function createMemoryConfigStore(): WebBridgeConfigStore {
  let state: WebBridgeConfig = {};
  return {
    load: () => ({ ...state }),
    save: (patch) => {
      const next: WebBridgeConfig = { ...state };
      if (patch.clearApiKey) {
        delete next.apiKey;
      } else if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) {
        next.apiKey = patch.apiKey.trim();
      }
      if (patch.model !== undefined) next.model = patch.model;
      if (patch.baseURL !== undefined) next.baseURL = patch.baseURL;
      if (patch.provider !== undefined) next.provider = patch.provider;
      if (patch.preset !== undefined) next.preset = patch.preset;
      if (patch.maxToolRounds !== undefined) next.maxToolRounds = patch.maxToolRounds;
      if (patch.temperature !== undefined) next.temperature = patch.temperature;
      if (patch.theme !== undefined) next.theme = patch.theme;
      state = next;
      return { ...state };
    },
  };
}

function toPublicConfig(cfg: WebBridgeConfig, fallbackModel?: string) {
  const baseURL = cfg.baseURL ?? '';
  const provider = cfg.provider ?? 'auto';
  return {
    baseURL,
    model: cfg.model || fallbackModel || '',
    provider,
    preset: cfg.preset || detectModelPreset(baseURL, provider),
    maxToolRounds: cfg.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS,
    temperature: cfg.temperature ?? null,
    theme: cfg.theme ?? 'system',
  };
}

function sanitizeSettingsPatch(
  raw: Partial<WebBridgeConfig> & { clearApiKey?: boolean },
): Partial<WebBridgeConfig> & { clearApiKey?: boolean } {
  const out: Partial<WebBridgeConfig> & { clearApiKey?: boolean } = {};
  if (raw.clearApiKey === true) {
    out.clearApiKey = true;
  } else if (typeof raw.apiKey === 'string' && raw.apiKey.trim()) {
    out.apiKey = raw.apiKey.trim();
  }
  if (typeof raw.model === 'string') out.model = raw.model.trim();
  if (typeof raw.baseURL === 'string') out.baseURL = raw.baseURL.trim();
  if (raw.provider === 'auto' || raw.provider === 'openai' || raw.provider === 'anthropic') {
    out.provider = raw.provider;
  }
  if (typeof raw.preset === 'string') out.preset = raw.preset.trim();
  if (typeof raw.maxToolRounds === 'number' && Number.isFinite(raw.maxToolRounds)) {
    out.maxToolRounds = raw.maxToolRounds;
  }
  if (typeof raw.temperature === 'number' && Number.isFinite(raw.temperature)) {
    out.temperature = raw.temperature;
  }
  if (raw.theme === 'dark' || raw.theme === 'light' || raw.theme === 'system') {
    out.theme = raw.theme;
  }
  return out;
}

export function attachWebBridge(
  clientWs: WebSocket,
  opts: WebBridgeOptions,
): { close(): Promise<void> } {
  let activeWorkspaceRoot = opts.workspaceRoot;
  let recentWorkspaces = opts.recentWorkspaces ? [...opts.recentWorkspaces] : [];
  const roots = opts.workspaceRoots?.length ? [...opts.workspaceRoots] : [opts.workspaceRoot];
  const configStore = opts.configStore ?? createMemoryConfigStore();
  const historyMemento = new FileMemento(
    path.join(opts.workspaceRoot, '.codehelm', 'history.json'),
  );
  const history = new SessionHistoryStore(historyMemento);
  const activeSessions = new Map<string, ActiveSessionSummary>();
  const closedSessions = new Set<string>();
  const pendingPatches = new Map<string, EventFilePatchPending>();
  const pendingApprovals = new Map<string, { sessionId: string }>();
  const pendingPlans = new Map<string, { sessionId: string }>();
  let replayingSessionId = '';
  let replayedPendingKeys: Set<string> | null = null;
  let lastSessionTs = 0;
  let pendingCompactSummary: { sessionId: string; summary: string } | undefined;
  let catalogCache: ModelCatalogCache | undefined;
  let catalogRefresh: Promise<void> | undefined;
  let currentSessionId = '';
  let currentWorktree: WorktreeInfo | null = null;
  let agent: 'mock' | 'real' | undefined;
  let agentReason: 'no-api-key' | 'forced-mock' | undefined;
  let model: string | undefined;
  let daemonVersion: string | undefined;
  let worktreeSupported = false;
  let closed = false;

  function nextSessionTs(): number {
    const now = Date.now();
    lastSessionTs = now > lastSessionTs ? now : lastSessionTs + 1;
    return lastSessionTs;
  }

  function countPendingForSession(sid: string): number {
    let count = 0;
    for (const p of pendingPatches.values()) {
      if (p.sessionId === sid) count += 1;
    }
    for (const a of pendingApprovals.values()) {
      if (a.sessionId === sid) count += 1;
    }
    for (const pl of pendingPlans.values()) {
      if (pl.sessionId === sid) count += 1;
    }
    return count;
  }

  function clearPendingForSession(sid: string): void {
    for (const [id, p] of pendingPatches) {
      if (p.sessionId === sid) pendingPatches.delete(id);
    }
    for (const [id, a] of pendingApprovals) {
      if (a.sessionId === sid) pendingApprovals.delete(id);
    }
    for (const [id, pl] of pendingPlans) {
      if (pl.sessionId === sid) pendingPlans.delete(id);
    }
  }

  function ensureActiveSession(
    sid: string,
    patch?: Partial<Omit<ActiveSessionSummary, 'sessionId'>>,
  ): ActiveSessionSummary {
    let entry = activeSessions.get(sid);
    if (!entry) {
      entry = {
        sessionId: sid,
        title: patch?.title ?? '',
        status: patch?.status ?? 'idle',
        worktree: patch?.worktree ?? null,
        pendingCount: patch?.pendingCount ?? countPendingForSession(sid),
        updatedAt: patch?.updatedAt ?? nextSessionTs(),
      };
      activeSessions.set(sid, entry);
    } else if (patch) {
      if (patch.title !== undefined) entry.title = patch.title;
      if (patch.status !== undefined) entry.status = patch.status;
      if (patch.worktree !== undefined) entry.worktree = patch.worktree;
      if (patch.pendingCount !== undefined) entry.pendingCount = patch.pendingCount;
      entry.updatedAt = patch.updatedAt ?? nextSessionTs();
    }
    return entry;
  }

  function syncSessionAfterPendingResolved(sid: string): void {
    const entry = activeSessions.get(sid);
    if (!entry) return;
    const remaining = countPendingForSession(sid);
    entry.pendingCount = remaining;
    entry.updatedAt = nextSessionTs();
    if (remaining === 0 && isPendingSessionStatus(entry.status)) {
      entry.status = 'running';
    }
  }

  function listActiveSessions(): ActiveSessionSummary[] {
    return [...activeSessions.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((s) => ({
        ...s,
        worktree: s.worktree ? { ...s.worktree } : null,
      }));
  }

  function emitSessionsList(): void {
    sendClient({
      kind: 'event',
      method: 'web.sessions.updated',
      params: {
        currentSessionId,
        sessions: listActiveSessions(),
      },
    });
  }

  // ---------------------------------------------------------------------------
  // 轻量 Daemon JSON-RPC 客户端
  // ---------------------------------------------------------------------------
  let nextRpcId = 1;
  const pendingRpc = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();

  const daemonWs = new WebSocket(`ws://127.0.0.1:${opts.daemonPort}`, {
    headers: { Authorization: `Bearer ${opts.daemonToken}` },
    handshakeTimeout: 10_000,
  });

  const isDaemonOpen = () => daemonWs.readyState === WebSocket.OPEN;

  function sendClient(payload: unknown): void {
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(JSON.stringify(payload));
    }
  }

  function sendNotice(text: string, action?: Record<string, unknown>): void {
    sendClient({
      kind: 'event',
      method: 'notice',
      params: action ? { text, action } : { text },
    });
  }

  function sendError(message: string): void {
    sendClient({ kind: 'event', method: EVENTS.Error, params: { message } });
  }

  function rejectAllRpc(err: Error): void {
    for (const entry of pendingRpc.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pendingRpc.clear();
  }

  function request<T = unknown>(
    method: string,
    params?: unknown,
    timeoutMs = RPC_TIMEOUT_MS,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (!isDaemonOpen()) {
        reject(new Error('Daemon 未连接'));
        return;
      }
      const id = nextRpcId++;
      const timer = setTimeout(() => {
        pendingRpc.delete(id);
        reject(new Error(`请求超时: ${method}`));
      }, timeoutMs);
      pendingRpc.set(id, { resolve: (v) => resolve(v as T), reject, timer });
      const req: JsonRpcRequest = { jsonrpc: '2.0', id, method, params };
      daemonWs.send(JSON.stringify(req));
    });
  }

  // ---------------------------------------------------------------------------
  // Daemon 握手（打开后自动 initialize，必要时补 session.create）
  // ---------------------------------------------------------------------------
  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  let readySettled = false;
  const readyPromise = new Promise<void>((resolve, reject) => {
    resolveReady = () => {
      if (!readySettled) {
        readySettled = true;
        resolve();
      }
    };
    rejectReady = (err: Error) => {
      if (!readySettled) {
        readySettled = true;
        reject(err);
      }
    };
  });
  // 防止浏览器尚未发 ready 前 daemon 就失败产生 unhandledRejection
  readyPromise.catch(() => {});

  daemonWs.on('open', () => {
    void (async () => {
      try {
        const saved = configStore.load();
        const savedModel =
          saved.baseURL ||
          saved.model ||
          saved.provider ||
          saved.temperature !== undefined ||
          saved.maxToolRounds !== undefined
            ? {
                ...(saved.baseURL ? { baseURL: saved.baseURL } : {}),
                ...(saved.model ? { model: saved.model } : {}),
                ...(saved.provider ? { provider: saved.provider } : {}),
                ...(saved.temperature !== undefined ? { temperature: saved.temperature } : {}),
                ...(saved.maxToolRounds !== undefined
                  ? { maxToolRounds: saved.maxToolRounds }
                  : {}),
              }
            : undefined;
        const initRes = await request<InitializeResult & { model?: string }>(METHODS.Initialize, {
          workspaceRoot: opts.workspaceRoot,
          ...(opts.workspaceRoots?.length ? { workspaceRoots: opts.workspaceRoots } : {}),
          ...(saved.apiKey ? { apiKey: saved.apiKey } : {}),
          ...(savedModel ? { model: savedModel } : {}),
          client: { name: 'codehelm-web', version: '1.0' },
        });
        agent = initRes.agent;
        agentReason = initRes.agentReason;
        model = initRes.model;
        daemonVersion = initRes.daemonVersion;
        worktreeSupported = !!initRes.capabilities?.worktree;
        if (initRes.sessionId) {
          currentSessionId = initRes.sessionId;
          currentWorktree = null;
        } else {
          const created = await request<SessionCreateResult>(METHODS.SessionCreate, {});
          currentSessionId = created.sessionId;
          currentWorktree = created.worktree ?? null;
        }
        if (currentSessionId) {
          ensureActiveSession(currentSessionId, {
            status: 'idle',
            worktree: currentWorktree,
            pendingCount: 0,
          });
        }
        resolveReady();
      } catch (err) {
        rejectReady(err instanceof Error ? err : new Error(String(err)));
      }
    })();
  });

  daemonWs.on('message', (data: RawData) => {
    const raw = data.toString();
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let msg: unknown;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (isJsonRpcResponse(msg)) {
        const id = typeof msg.id === 'number' ? msg.id : Number(msg.id);
        const entry = pendingRpc.get(id);
        if (!entry) continue;
        pendingRpc.delete(id);
        clearTimeout(entry.timer);
        if (msg.error) {
          const err = new Error(msg.error.message) as Error & { code?: number };
          err.code = msg.error.code;
          entry.reject(err);
        } else {
          entry.resolve(msg.result);
        }
      } else if (isJsonRpcNotification(msg)) {
        handleDaemonNotification(msg);
      }
    }
  });

  daemonWs.on('error', (err: Error) => {
    rejectReady(err);
  });

  daemonWs.on('close', () => {
    const err = new Error('Daemon 连接已断开');
    rejectReady(err);
    rejectAllRpc(err);
    if (!closed) {
      sendClient({ kind: 'status', status: 'disconnected', detail: 'Daemon 连接已断开' });
    }
  });

  // ---------------------------------------------------------------------------
  // Daemon 通知转发、多会话隔离与历史落盘
  // ---------------------------------------------------------------------------
  function handleDaemonNotification(n: JsonRpcNotification): void {
    const { method, params } = n;
    const p =
      params && typeof params === 'object' ? (params as Record<string, unknown>) : undefined;
    const eventSid = typeof p?.sessionId === 'string' ? p.sessionId : '';
    const isReplaying = Boolean(eventSid && replayingSessionId && eventSid === replayingSessionId);
    const isClosed = Boolean(eventSid && closedSessions.has(eventSid));
    const isBackground = Boolean(eventSid && currentSessionId && eventSid !== currentSessionId);
    let rollbackNotice: { changed: number; sid: string } | undefined;
    let shouldEmitSessions = false;

    if (!isReplaying) {
      if (method === EVENTS.FilePatchPending) {
        const patch = params as EventFilePatchPending;
        if (patch?.patchId) {
          pendingPatches.set(patch.patchId, patch);
        }
      } else if (method === EVENTS.FilePatchResult) {
        const res = params as EventFilePatchResult;
        if (res?.patchId) {
          pendingPatches.delete(res.patchId);
        }
      } else if (method === EVENTS.ApprovalRequest) {
        const approval = params as EventApprovalRequest;
        if (approval?.approvalId) {
          pendingApprovals.set(approval.approvalId, {
            sessionId: approval.sessionId || eventSid,
          });
        }
      } else if (method === 'approval.responded' || method === 'approval.expired') {
        const approvalId = typeof p?.approvalId === 'string' ? p.approvalId : '';
        if (approvalId) pendingApprovals.delete(approvalId);
      } else if (method === EVENTS.PlanRequest) {
        const plan = params as EventPlanRequest;
        if (plan?.planId) {
          pendingPlans.set(plan.planId, {
            sessionId: plan.sessionId || eventSid,
          });
        }
      } else if (method === 'plan.responded' || method === 'plan.expired') {
        const planId = typeof p?.planId === 'string' ? p.planId : '';
        if (planId) pendingPlans.delete(planId);
      } else if (method === EVENTS.SessionEnded && eventSid) {
        clearPendingForSession(eventSid);
      }
    } else if (eventSid === currentSessionId && replayedPendingKeys) {
      if (method === EVENTS.FilePatchPending && typeof p?.patchId === 'string') {
        replayedPendingKeys.add(`patch:${p.patchId}`);
      } else if (method === EVENTS.ApprovalRequest && typeof p?.approvalId === 'string') {
        replayedPendingKeys.add(`approval:${p.approvalId}`);
      } else if (method === EVENTS.PlanRequest && typeof p?.planId === 'string') {
        replayedPendingKeys.add(`plan:${p.planId}`);
      }
    }

    if (eventSid && !isReplaying) {
      switch (method) {
        case EVENTS.SessionStarted:
          history.startSession(eventSid, (params as EventSessionStarted).title);
          break;
        case EVENTS.MessageDelta:
          history.appendAssistantDelta(eventSid, (params as EventMessageDelta).delta);
          break;
        case EVENTS.MessageDone:
          history.finishAssistant(eventSid);
          break;
        case EVENTS.SessionEnded: {
          history.endSession(eventSid);
          const changed = (params as EventSessionEnded).changedFiles;
          if (typeof changed === 'number' && changed > 0 && !isBackground && !isClosed) {
            rollbackNotice = { changed, sid: eventSid };
          }
          break;
        }
        default:
          break;
      }
    }

    if (eventSid && !isClosed && !isReplaying) {
      const existing = activeSessions.get(eventSid);
      const prevStatus = existing?.status;
      const prevTitle = existing?.title;
      const prevPending = existing?.pendingCount;
      const entry = ensureActiveSession(eventSid);
      entry.updatedAt = nextSessionTs();

      switch (method) {
        case EVENTS.SessionStarted: {
          const started = params as EventSessionStarted;
          entry.status = 'running';
          if (typeof started?.title === 'string' && started.title.trim()) {
            entry.title = summarizeSessionTitle(started.title);
          }
          break;
        }
        case EVENTS.ApprovalRequest:
          entry.status = 'pending_approval';
          break;
        case 'approval.responded':
        case 'approval.expired':
          if (entry.status === 'pending_approval') entry.status = 'running';
          break;
        case EVENTS.FilePatchPending:
          entry.status = 'pending_patch';
          break;
        case EVENTS.FilePatchResult:
          if (entry.status === 'pending_patch') entry.status = 'running';
          break;
        case EVENTS.PlanRequest:
          entry.status = 'pending_plan';
          break;
        case 'plan.responded':
        case 'plan.expired':
          if (entry.status === 'pending_plan') entry.status = 'running';
          break;
        case EVENTS.SessionEnded: {
          const ended = params as EventSessionEnded;
          entry.status =
            ended?.reason === 'canceled'
              ? 'canceled'
              : ended?.reason === 'error'
                ? 'error'
                : 'completed';
          break;
        }
        case EVENTS.Error:
          entry.status = 'error';
          break;
        default:
          break;
      }

      if (p && 'worktree' in p && (p.worktree === null || typeof p.worktree === 'object')) {
        entry.worktree = (p.worktree as WorktreeInfo | null) ?? null;
      }
      entry.pendingCount = countPendingForSession(eventSid);
      if (
        entry.pendingCount === 0 &&
        isPendingSessionStatus(entry.status) &&
        method !== EVENTS.ApprovalRequest &&
        method !== EVENTS.FilePatchPending &&
        method !== EVENTS.PlanRequest
      ) {
        entry.status = 'running';
      }

      const stateChanged =
        !existing ||
        entry.status !== prevStatus ||
        entry.title !== prevTitle ||
        entry.pendingCount !== prevPending;
      if (stateChanged || SESSION_STATE_CHANGE_EVENTS.has(method)) {
        shouldEmitSessions = true;
      }
    }

    if (isClosed) {
      return;
    }

    // 后台会话事件严禁串流到前台聊天流，仅推送会话列表快照更新侧边状态徽标
    if (isBackground) {
      if (shouldEmitSessions) {
        emitSessionsList();
      }
      return;
    }

    sendClient({ kind: 'event', method, params });

    if (shouldEmitSessions) {
      emitSessionsList();
    }

    if (rollbackNotice) {
      sendNotice(
        `本次会话改动了 ${rollbackNotice.changed} 个文件，可一键回滚到会话开始前。\n` +
          '回滚前会先弹确认；编辑器里有未保存改动的文件会被跳过，不会覆盖你正在编辑的内容。',
        { label: '回滚本次改动', kind: 'rollback.session', sessionId: rollbackNotice.sid },
      );
    }
  }

  // ---------------------------------------------------------------------------
  // 辅助操作
  // ---------------------------------------------------------------------------
  async function createSession(worktree?: boolean): Promise<string> {
    const res = await request<SessionCreateResult>(
      METHODS.SessionCreate,
      worktree ? { worktree: true } : {},
    );
    currentSessionId = res.sessionId;
    currentWorktree = res.worktree ?? null;
    closedSessions.delete(currentSessionId);
    ensureActiveSession(currentSessionId, {
      title: res.title ? summarizeSessionTitle(res.title) : '',
      status: 'idle',
      worktree: currentWorktree,
      pendingCount: 0,
    });
    sendClient({
      kind: 'session.reset',
      sessionId: currentSessionId,
      reason: 'new',
      worktree: currentWorktree,
    });
    sendClient({
      kind: 'event',
      method: 'worktree.info',
      params: { worktree: currentWorktree },
    });
    emitSessionsList();
    return currentSessionId;
  }

  async function switchToSession(target: string): Promise<void> {
    const entry = target ? activeSessions.get(target) : undefined;
    if (!entry) {
      sendError(`会话不存在或已关闭：${target || '(空)'}`);
      return;
    }

    currentSessionId = target;
    currentWorktree = entry.worktree ? { ...entry.worktree } : null;

    sendClient({
      kind: 'session.reset',
      sessionId: currentSessionId,
      reason: 'switch',
      worktree: currentWorktree,
    });
    sendClient({
      kind: 'event',
      method: 'worktree.info',
      params: { worktree: currentWorktree },
    });

    const rec = history.get(target);
    if (rec) {
      sendClient({ kind: 'event', method: 'history.loaded', params: rec });
    }

    if (isActiveSessionStatus(entry.status) && isDaemonOpen()) {
      const seenPending = new Set<string>();
      replayingSessionId = target;
      replayedPendingKeys = seenPending;
      try {
        const resumed = await request<SessionResumeResult>(METHODS.SessionResume, {
          sessionId: target,
          lastSeq: 0,
        });
        if (resumed && typeof resumed === 'object') {
          clearPendingForSession(target);
          if (resumed.pendingApproval) {
            const approvalPayload: EventApprovalRequest = {
              sessionId: target,
              ...resumed.pendingApproval,
            };
            pendingApprovals.set(approvalPayload.approvalId, { sessionId: target });
            if (!seenPending.has(`approval:${approvalPayload.approvalId}`)) {
              sendClient({
                kind: 'event',
                method: EVENTS.ApprovalRequest,
                params: approvalPayload,
              });
            }
          }
          if (resumed.pendingPatch) {
            const patchPayload: EventFilePatchPending = {
              sessionId: target,
              ...resumed.pendingPatch,
            };
            pendingPatches.set(patchPayload.patchId, patchPayload);
            if (!seenPending.has(`patch:${patchPayload.patchId}`)) {
              sendClient({
                kind: 'event',
                method: EVENTS.FilePatchPending,
                params: patchPayload,
              });
            }
          }
          if (resumed.pendingPlan) {
            const planPayload: EventPlanRequest = {
              sessionId: target,
              ...resumed.pendingPlan,
            };
            pendingPlans.set(planPayload.planId, { sessionId: target });
            if (!seenPending.has(`plan:${planPayload.planId}`)) {
              sendClient({
                kind: 'event',
                method: EVENTS.PlanRequest,
                params: planPayload,
              });
            }
          }
          if (resumed.worktree !== undefined) {
            entry.worktree = resumed.worktree ? { ...resumed.worktree } : null;
            currentWorktree = entry.worktree ? { ...entry.worktree } : null;
            sendClient({
              kind: 'event',
              method: 'worktree.info',
              params: { worktree: currentWorktree },
            });
          }
          if (resumed.state && resumed.state !== 'idle') {
            entry.status = resumed.state;
          } else if (resumed.state === 'idle' && isActiveSessionStatus(entry.status)) {
            entry.status = history.get(target)?.endedAt ? 'completed' : 'idle';
          }
          entry.pendingCount = countPendingForSession(target);
          entry.updatedAt = nextSessionTs();
        }
      } catch {
        // 第三方或陈旧 daemon 不支持 session.resume 时降级：保留本地已缓存的挂起补丁卡片
        for (const patch of pendingPatches.values()) {
          if (patch.sessionId === target && !seenPending.has(`patch:${patch.patchId}`)) {
            sendClient({
              kind: 'event',
              method: EVENTS.FilePatchPending,
              params: patch,
            });
          }
        }
      } finally {
        if (replayingSessionId === target) replayingSessionId = '';
        if (replayedPendingKeys === seenPending) replayedPendingKeys = null;
      }
    }

    emitSessionsList();
  }

  async function refreshMemoryList(): Promise<void> {
    try {
      const res = await request<MemoryListResult>(METHODS.MemoryList, {});
      sendClient({
        kind: 'event',
        method: 'memory.loaded',
        params: { entries: res?.entries ?? [] },
      });
    } catch (err) {
      sendClient({
        kind: 'event',
        method: 'memory.loaded',
        params: { entries: [], error: err instanceof Error ? err.message : String(err) },
      });
    }
  }

  async function refreshWorktreeList(): Promise<void> {
    const res = await request<WorktreeListResult>(METHODS.WorktreeList, {});
    const list = (res?.worktrees ?? []).filter(
      (wt) => wt.sessionId !== currentSessionId || wt.status === 'orphaned',
    );
    sendClient({ kind: 'event', method: 'worktree.list', params: { worktrees: list } });
  }

  function resolveFileMentions(mentions: BrowserMessage['mentions']): Attachment[] {
    if (!Array.isArray(mentions) || mentions.length === 0) return [];
    const out: Attachment[] = [];
    const seen = new Set<string>();
    for (const m of mentions) {
      if (!m || m.kind !== 'file' || typeof m.path !== 'string' || !m.path.trim()) continue;
      try {
        const resolved =
          path.isAbsolute(m.path) && roots.length > 1
            ? assertPathInsideAny(roots, m.path).resolved
            : assertPathInside(activeWorkspaceRoot, m.path);
        const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
        if (seen.has(key)) continue;
        seen.add(key);
        const read = readTextCapped(resolved, MAX_MENTION_FILE_BYTES);
        const label = m.label?.trim() || path.basename(resolved);
        out.push({
          kind: 'file',
          path: resolved,
          name: `@${label}`,
          ...(read.truncated ? { contentOmitted: true } : { content: read.content }),
        });
      } catch {
        /* 越界或不可读文件跳过 */
      }
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // 独立模型配置与在线/本地模型探测（Spec 005）
  // ---------------------------------------------------------------------------
  function fallbackModelsFor(baseURL?: string, provider?: string) {
    const preset = getModelPreset(detectModelPreset(baseURL, provider));
    return preset?.fallbackModels;
  }

  function buildCatalogPayload(
    currentModel: string,
    live: string[] | undefined,
    meta: ModelCatalogMeta,
    fallbackModels?: readonly { id: string; label: string }[],
  ): { models: ModelOption[]; modelsHint: string } {
    const { models, hint } = buildModelCatalog({
      current: currentModel,
      live,
      fallbackModels,
      meta,
    });
    return { models, modelsHint: hint };
  }

  function modelCatalogPayload(
    currentModel: string,
    baseURL: string,
    hasApiKey: boolean,
    provider?: string,
  ): { models: ModelOption[]; modelsHint: string } {
    const endpoints = modelEndpointCandidates(baseURL);
    const fresh = isModelCatalogCacheFresh(catalogCache, baseURL, Date.now());
    const canFetch = shouldAttemptModelFetch({
      hasApiKey,
      officialBase: isOfficialDeepSeekEndpoint(baseURL),
    });
    return buildCatalogPayload(
      currentModel,
      fresh ? catalogCache?.models : undefined,
      {
        source: fresh ? 'cache' : 'builtin',
        endpointHost: endpointHostOf(endpoints[0]),
        fetchedAt: catalogCache?.fetchedAt,
        hasApiKey,
        failure: !fresh && !canFetch ? 'no-key' : undefined,
      },
      fallbackModelsFor(baseURL, provider),
    );
  }

  function pushCatalog(
    currentModel: string,
    live: string[] | undefined,
    meta: ModelCatalogMeta,
    fallbackModels?: readonly { id: string; label: string }[],
  ): void {
    if (closed) return;
    sendClient({
      kind: 'event',
      method: 'settings.models',
      params: buildCatalogPayload(currentModel, live, meta, fallbackModels),
    });
  }

  async function probeModelCatalog(probe: {
    baseURL?: string;
    apiKey?: string;
    provider?: string;
    currentModel?: string;
  }): Promise<void> {
    const stored = configStore.load();
    const baseURL = normalizeModelBaseUrl(probe.baseURL ?? stored.baseURL);
    const provider = probe.provider ?? stored.provider;
    const fallback = fallbackModelsFor(baseURL, provider);
    const apiKey = (probe.apiKey ?? '').trim() || (stored.apiKey ?? '').trim();
    const hasApiKey = Boolean(apiKey);
    const candidates = modelEndpointCandidates(baseURL);
    const endpointHost = endpointHostOf(candidates[0]);
    const currentModel = (probe.currentModel ?? stored.model ?? model ?? '').trim();

    if (
      !shouldAttemptModelFetch({ hasApiKey, officialBase: isOfficialDeepSeekEndpoint(baseURL) })
    ) {
      pushCatalog(
        currentModel,
        undefined,
        {
          source: 'builtin',
          endpointHost,
          hasApiKey,
          failure: 'no-key',
        },
        fallback,
      );
      return;
    }

    const result = await fetchModelIds({ candidates, apiKey: apiKey || undefined });
    if (closed) return;
    const host = endpointHostOf(result.endpoint ?? candidates[0]);
    if (result.ok) {
      const fetchedAt = Date.now();
      catalogCache = {
        baseURL,
        fetchedAt,
        models: result.ids,
        endpoint: result.endpoint,
      };
      pushCatalog(
        currentModel,
        result.ids,
        {
          source: 'live',
          endpointHost: host,
          fetchedAt,
          hasApiKey,
        },
        fallback,
      );
      return;
    }

    const failure: ModelFetchFailure = result.failure ?? 'network';
    pushCatalog(
      currentModel,
      undefined,
      {
        source: 'builtin',
        endpointHost: host || endpointHost,
        hasApiKey,
        failure,
        failureDetail: result.detail,
      },
      fallback,
    );
  }

  function refreshModelCatalog(cfg: WebBridgeConfig, force = false): Promise<void> {
    if (closed) return Promise.resolve();
    if (!force && catalogRefresh) return catalogRefresh;
    const baseURL = normalizeModelBaseUrl(cfg.baseURL);
    if (!force && isModelCatalogCacheFresh(catalogCache, baseURL, Date.now())) {
      return Promise.resolve();
    }
    const task = probeModelCatalog({
      baseURL: cfg.baseURL,
      apiKey: cfg.apiKey,
      provider: cfg.provider,
      currentModel: cfg.model || model,
    }).finally(() => {
      if (catalogRefresh === task) catalogRefresh = undefined;
    });
    catalogRefresh = task;
    return task;
  }

  // ---------------------------------------------------------------------------
  // 工程工作台路径与 Git 工具（Spec 005）
  // ---------------------------------------------------------------------------
  function resolveSafePath(targetPath: string): { root: string; resolved: string } {
    if (path.isAbsolute(targetPath) && roots.length > 1) {
      return assertPathInsideAny(roots, targetPath);
    }
    const resolved = assertPathInside(activeWorkspaceRoot, targetPath);
    return { root: canonicalize(activeWorkspaceRoot), resolved };
  }

  function toRelPosix(rootPath: string, absPath: string): string {
    const rel = path.relative(rootPath, absPath).replace(/\\/g, '/');
    return rel === '.' ? '' : rel;
  }

  function emitFileListFor(rawDir: string): void {
    let resolved: string;
    let root: string;
    try {
      ({ root, resolved } = resolveSafePath(rawDir));
    } catch (err) {
      sendNotice(`无法列出目录：${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    let dirents: fs.Dirent[];
    try {
      const st = fs.statSync(resolved);
      if (!st.isDirectory()) {
        sendNotice(`目标不是目录：${rawDir}`);
        return;
      }
      dirents = fs.readdirSync(resolved, { withFileTypes: true });
    } catch (err) {
      sendNotice(`无法读取目录：${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    const relDir = toRelPosix(root, resolved);
    const entries: Array<{
      name: string;
      path: string;
      kind: 'dir' | 'file';
      size?: number;
    }> = [];
    for (const d of dirents) {
      if (FS_IGNORED_NAMES.has(d.name)) continue;
      const full = path.join(resolved, d.name);
      let kind: 'dir' | 'file';
      let size: number | undefined;
      if (d.isDirectory()) {
        kind = 'dir';
      } else if (d.isFile()) {
        kind = 'file';
        try {
          size = fs.statSync(full).size;
        } catch {
          /* 忽略单文件 stat 失败 */
        }
      } else if (d.isSymbolicLink()) {
        try {
          resolveSafePath(full);
          const st = fs.statSync(full);
          kind = st.isDirectory() ? 'dir' : 'file';
          if (kind === 'file') size = st.size;
        } catch {
          continue;
        }
      } else {
        continue;
      }
      const relPath = relDir ? `${relDir}/${d.name}` : d.name;
      entries.push({
        name: d.name,
        path: relPath,
        kind,
        ...(size !== undefined ? { size } : {}),
      });
    }
    entries.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    sendClient({
      kind: 'event',
      method: 'web.fs.listed',
      params: { dir: relDir, entries: entries.slice(0, MAX_FS_LIST_ENTRIES) },
    });
  }

  async function emitGitStatus(): Promise<void> {
    try {
      const { stdout } = await execFileAsync('git', ['status', '--porcelain=v1', '-b'], {
        cwd: activeWorkspaceRoot,
        windowsHide: true,
        maxBuffer: MAX_GIT_BUFFER_BYTES,
      });
      const parsed = parseGitStatusPorcelain(stdout);
      sendClient({
        kind: 'event',
        method: 'web.git.status',
        params: { available: true, branch: parsed.branch, files: parsed.files },
      });
    } catch {
      sendClient({
        kind: 'event',
        method: 'web.git.status',
        params: { available: false, branch: '', files: [] },
      });
    }
  }

  async function emitServicesStatus(): Promise<void> {
    const harness = loadHarnessConfig(activeWorkspaceRoot);
    const decl = loadDeclarativeHooks(activeWorkspaceRoot);
    const detected = detectVerifyCommands(activeWorkspaceRoot, harness.config);
    const { sandbox, warnings } = detectSandbox(roots);

    let daemonSnapshot: ServicesListResult | null = null;
    if (isDaemonOpen()) {
      try {
        const res = await request<ServicesListResult>(METHODS.ServicesList, {});
        if (res && Array.isArray(res.services)) {
          daemonSnapshot = res;
        }
      } catch {
        // 兼容外部第三方 daemon（未实现 services.list 时优雅降级）
        daemonSnapshot = null;
      }
    }

    const daemonServices = daemonSnapshot?.services ?? [];
    const registeredTools = daemonSnapshot?.tools ?? [];
    const registeredContextProviders = daemonSnapshot?.contextProviders ?? [];
    const registeredHooks = daemonSnapshot?.hooks ?? [];
    const liveRegistry = Boolean(daemonSnapshot);

    const coreServices = daemonServices.filter((s) => s.kind === 'core');
    const readyCoreCount = coreServices.filter((s) => s.status === 'ready').length;
    const hasDegradedCore = coreServices.some((s) => s.status === 'degraded');
    const coreStatus: 'ready' | 'degraded' | 'idle' | 'disabled' = !liveRegistry
      ? 'degraded'
      : coreServices.length === 0
        ? 'idle'
        : hasDegradedCore
          ? 'degraded'
          : readyCoreCount > 0
            ? 'ready'
            : 'disabled';

    const sandboxService = daemonServices.find((s) => s.name === 'sandbox');
    const daemonSandboxMode =
      typeof sandboxService?.meta?.mode === 'string' ? sandboxService.meta.mode : undefined;
    const daemonSandboxWarnings = Array.isArray(sandboxService?.meta?.warnings)
      ? sandboxService.meta.warnings.filter((w): w is string => typeof w === 'string')
      : undefined;
    const effectiveSandboxMode = daemonSandboxMode ?? sandbox.kind;
    const effectiveSandboxWarnings = daemonSandboxWarnings ?? warnings;
    const sandboxSlotStatus: 'ready' | 'degraded' | 'disabled' =
      sandboxService?.status ?? (effectiveSandboxWarnings.length === 0 ? 'ready' : 'degraded');

    sendClient({
      kind: 'event',
      method: 'web.services.status',
      params: {
        workspaceRoot: activeWorkspaceRoot,
        harnessConfigSource: harness.source ?? null,
        harnessWarnings: harness.warnings,
        protectedPaths: harness.config.protectedPaths ?? [],
        verifyCommands: detected.map((d) => ({
          name: d.name,
          command: d.command,
          source: d.source,
        })),
        sandboxMode: effectiveSandboxMode,
        sandboxWarnings: effectiveSandboxWarnings,
        worktreeSupported,
        agent: agent ?? 'mock',
        model: model ?? '',
        daemonServices,
        registeredTools,
        registeredContextProviders,
        registeredHooks,
        declarativeHooks: {
          source: decl.source ?? null,
          count: decl.hooks.length,
          warnings: decl.warnings,
        },
        liveRegistry,
        slots: [
          {
            name: 'core',
            label: liveRegistry
              ? `内核运行时服务（${readyCoreCount}/${coreServices.length} 就绪）`
              : '内核运行时服务（未连接实时注册表）',
            status: coreStatus,
            count: readyCoreCount,
          },
          {
            name: 'tools',
            label: '扩展工具槽',
            status: liveRegistry && registeredTools.length > 0 ? 'ready' : 'idle',
            count: registeredTools.length,
          },
          {
            name: 'context',
            label: '上下文提供者槽',
            status: liveRegistry && registeredContextProviders.length > 0 ? 'ready' : 'idle',
            count: registeredContextProviders.length,
          },
          {
            name: 'hooks',
            label: '生命周期钩子槽',
            status: liveRegistry && registeredHooks.length > 0 ? 'ready' : 'idle',
            count: registeredHooks.length,
          },
          {
            name: 'verify',
            label: '工程校验槽',
            status: detected.length > 0 ? 'ready' : 'idle',
            count: detected.length,
          },
          {
            name: 'sandbox',
            label: `命令沙箱（${effectiveSandboxMode}）`,
            status: sandboxSlotStatus,
            count: sandboxSlotStatus === 'ready' ? 1 : 0,
          },
        ],
      },
    });
  }

  // ---------------------------------------------------------------------------
  // 浏览器消息分发
  // ---------------------------------------------------------------------------
  async function handleClientMessage(msg: BrowserMessage): Promise<void> {
    switch (msg.kind) {
      case 'ready': {
        await readyPromise;
        sendClient({
          kind: 'init',
          state: {
            sessionId: currentSessionId,
            connected: isDaemonOpen(),
            history: history.list(),
            sessions: listActiveSessions(),
            agent,
            agentReason,
            model,
            daemonVersion,
            worktreeSupported,
            worktreeDefault: false,
            worktree: currentWorktree,
            locale: opts.locale || 'zh-cn',
            workspaceRoot: activeWorkspaceRoot,
            workspaceName: path.basename(activeWorkspaceRoot),
            workspaces: recentWorkspaces,
            isWebWorkbench: true,
          },
        });
        return;
      }

      case 'send': {
        await readyPromise;
        const imgCheck = sanitizeImageAttachments(msg.images);
        if (!imgCheck.ok) {
          sendError(`图片附件：${imgCheck.reason}`);
          return;
        }
        const prompt = typeof msg.prompt === 'string' ? msg.prompt.trim() : '';
        if (!prompt && imgCheck.images.length === 0) {
          sendNotice('请输入 Prompt，或附加一张图片');
          return;
        }
        const mentionAttachments = resolveFileMentions(msg.mentions);
        let attachments: Attachment[] = [...imgCheck.images, ...mentionAttachments];
        const targetSid = currentSessionId;

        sendClient({
          kind: 'event',
          method: 'user.message',
          params: {
            text: prompt,
            attachments: summarizeAttachments(attachments),
            planMode: msg.planMode || undefined,
          },
        });

        if (
          pendingCompactSummary &&
          (!pendingCompactSummary.sessionId || pendingCompactSummary.sessionId === targetSid)
        ) {
          attachments = [
            {
              kind: 'text',
              name: '前序对话压缩摘要',
              content: pendingCompactSummary.summary,
            },
            ...attachments,
          ];
          pendingCompactSummary = undefined;
        }

        if (targetSid) {
          history.appendUser(targetSid, prompt);
          const entry = ensureActiveSession(targetSid);
          if (!entry.title && prompt) {
            entry.title = summarizeSessionTitle(prompt);
          }
          entry.updatedAt = nextSessionTs();
        }
        await request(METHODS.SessionSend, {
          sessionId: targetSid,
          prompt,
          attachments,
          planMode: !!msg.planMode,
          ...(msg.devMode ? { devMode: true } : {}),
        });
        if (targetSid) {
          const entry = activeSessions.get(targetSid);
          if (entry && !isActiveSessionStatus(entry.status)) {
            entry.status = 'running';
            entry.updatedAt = nextSessionTs();
            emitSessionsList();
          }
        }
        return;
      }

      case 'cancel': {
        if (!currentSessionId) return;
        await request(METHODS.SessionCancel, { sessionId: currentSessionId }).catch(() => {});
        return;
      }

      case 'session.new': {
        await readyPromise;
        await createSession(!!msg.worktree);
        return;
      }

      case 'web.sessions.list': {
        await readyPromise;
        emitSessionsList();
        return;
      }

      case 'web.sessions.create': {
        await readyPromise;
        await createSession(Boolean(msg.worktree));
        return;
      }

      case 'web.sessions.switch': {
        await readyPromise;
        const target = typeof msg.sessionId === 'string' ? msg.sessionId.trim() : '';
        await switchToSession(target);
        return;
      }

      case 'web.sessions.close': {
        await readyPromise;
        const target =
          (typeof msg.sessionId === 'string' && msg.sessionId.trim()) || currentSessionId;
        const entry = target ? activeSessions.get(target) : undefined;
        if (!entry) {
          sendError(`会话不存在或已关闭：${target || '(空)'}`);
          return;
        }
        if (isActiveSessionStatus(entry.status) && isDaemonOpen()) {
          await request(METHODS.SessionCancel, { sessionId: target }).catch(() => {});
        }
        closedSessions.add(target);
        clearPendingForSession(target);
        activeSessions.delete(target);

        if (target !== currentSessionId) {
          emitSessionsList();
          return;
        }

        const remaining = listActiveSessions();
        if (remaining.length > 0) {
          await switchToSession(remaining[0].sessionId);
        } else {
          await createSession(false);
        }
        return;
      }

      case 'approval.respond': {
        if (!msg.approvalId) return;
        const sid =
          (typeof msg.sessionId === 'string' && msg.sessionId.trim()) ||
          pendingApprovals.get(msg.approvalId)?.sessionId ||
          currentSessionId;
        try {
          await request(METHODS.ApprovalRespond, {
            sessionId: sid,
            approvalId: msg.approvalId,
            approved: !!msg.approved,
            trust: msg.trust,
          });
          pendingApprovals.delete(msg.approvalId);
          syncSessionAfterPendingResolved(sid);
          emitSessionsList();
        } catch (err) {
          const code = (err as { code?: number } | null)?.code;
          if (code === ERROR_CODES.Expired || code === ERROR_CODES.NotFound) {
            pendingApprovals.delete(msg.approvalId);
            syncSessionAfterPendingResolved(sid);
            sendClient({
              kind: 'event',
              method: 'approval.expired',
              params: { approvalId: msg.approvalId, sessionId: sid },
            });
            emitSessionsList();
          } else {
            throw err;
          }
        }
        return;
      }

      case 'plan.respond': {
        if (!msg.planId) return;
        const sid =
          (typeof msg.sessionId === 'string' && msg.sessionId.trim()) ||
          pendingPlans.get(msg.planId)?.sessionId ||
          currentSessionId;
        try {
          await request(METHODS.PlanRespond, {
            sessionId: sid,
            planId: msg.planId,
            approved: !!msg.approved,
            note: msg.note,
          });
          pendingPlans.delete(msg.planId);
          syncSessionAfterPendingResolved(sid);
          emitSessionsList();
        } catch (err) {
          const code = (err as { code?: number } | null)?.code;
          if (code === ERROR_CODES.Expired || code === ERROR_CODES.NotFound) {
            pendingPlans.delete(msg.planId);
            syncSessionAfterPendingResolved(sid);
            sendClient({
              kind: 'event',
              method: 'plan.expired',
              params: { planId: msg.planId, sessionId: sid },
            });
            emitSessionsList();
          } else {
            throw err;
          }
        }
        return;
      }

      case 'patch.accept':
      case 'patch.reject':
      case 'patch.applyEdited': {
        if (!msg.patchId) return;
        const sid =
          (typeof msg.sessionId === 'string' && msg.sessionId.trim()) ||
          pendingPatches.get(msg.patchId)?.sessionId ||
          currentSessionId;
        try {
          await request(METHODS.FilePatchRespond, {
            sessionId: sid,
            patchId: msg.patchId,
            accept: msg.kind !== 'patch.reject',
            ...(msg.kind === 'patch.applyEdited' && typeof msg.content === 'string'
              ? { content: msg.content }
              : {}),
          });
        } catch (err) {
          const code = (err as { code?: number } | null)?.code;
          if (code === ERROR_CODES.Expired || code === ERROR_CODES.NotFound) {
            pendingPatches.delete(msg.patchId);
            syncSessionAfterPendingResolved(sid);
            emitSessionsList();
          }
          throw err;
        }
        return;
      }

      case 'patch.openDiff': {
        if (!msg.patchId) return;
        const patch = pendingPatches.get(msg.patchId);
        if (!patch) {
          sendNotice('该补丁已过期或不存在，无法打开 Diff 预览。');
          return;
        }
        sendClient({ kind: 'event', method: 'web.diff.open', params: patch });
        return;
      }

      case 'mention.query': {
        const query = typeof msg.query === 'string' ? msg.query : '';
        const q = query.trim().toLowerCase();
        const found = await globFiles(activeWorkspaceRoot, [], '*', { maxResults: 200 });
        const items: Array<{
          id: string;
          kind: 'file';
          label: string;
          detail: string;
          path: string;
        }> = [];
        for (const abs of found.files) {
          const rel = path.relative(activeWorkspaceRoot, abs).replace(/\\/g, '/');
          const label = path.basename(abs) || rel;
          if (q && !label.toLowerCase().includes(q) && !rel.toLowerCase().includes(q)) continue;
          items.push({ id: rel, kind: 'file', label, detail: rel, path: abs });
          if (items.length >= MAX_MENTION_RESULTS) break;
        }
        sendClient({ kind: 'event', method: 'mention.results', params: { query, items } });
        return;
      }

      case 'history.open': {
        const rec = msg.sessionId ? history.get(msg.sessionId) : undefined;
        if (!rec) {
          sendNotice('未找到该历史会话记录。');
          return;
        }
        sendClient({ kind: 'event', method: 'history.loaded', params: rec });
        return;
      }

      case 'history.export': {
        const sid = msg.sessionId || currentSessionId;
        const rec = sid ? history.get(sid) : undefined;
        if (!rec || rec.messages.length === 0) {
          sendNotice('该会话暂无对话内容可导出。');
          return;
        }
        const lines: string[] = [
          `# ${rec.title || 'CodeHelm 会话记录'}`,
          '',
          `- **Session ID**: \`${rec.sessionId}\``,
          `- **创建时间**: ${new Date(rec.createdAt).toLocaleString()}`,
          ...(rec.endedAt ? [`- **结束时间**: ${new Date(rec.endedAt).toLocaleString()}`] : []),
          `- **消息数量**: ${rec.messages.length}`,
        ];
        if (isDaemonOpen()) {
          try {
            const traj = await request<TrajectoryListResult>(METHODS.TrajectoryList, {
              sessionId: rec.sessionId,
            });
            if (traj?.records?.length) {
              const s = summarizeTrajectory(traj.records);
              if (s.calls > 0 || s.tools.calls > 0) {
                const cachedNote = s.cached > 0 ? `（缓存命中 ${s.cached}）` : '';
                lines.push(
                  `- **用量汇总**: ${s.estimated ? '约 ' : ''}${formatTokens(s.total)} token${cachedNote} · ` +
                    `${s.calls} 次模型调用 · ${s.tools.calls} 次工具执行`,
                );
              }
            }
          } catch {
            /* 轨迹不可用时仍导出完整对话 */
          }
        }
        lines.push('', '---', '');
        for (const m of rec.messages) {
          const role =
            m.role === 'user' ? '## 用户' : m.role === 'assistant' ? '## 助手' : '## 系统';
          lines.push(`${role} (${new Date(m.ts).toLocaleTimeString()})`, '', m.text, '');
        }
        sendClient({
          kind: 'event',
          method: 'history.exported',
          params: { filename: `codehelm-${rec.sessionId}.md`, content: lines.join('\n') },
        });
        return;
      }

      case 'slash.rules': {
        const rules = loadProjectRulesSection(activeWorkspaceRoot);
        if (!rules) {
          sendNotice(
            '当前工作区暂未配置项目规范。\n可在工作区根目录创建 `AGENTS.md` 或 `.codehelm/rules.md`。',
          );
          return;
        }
        sendNotice(
          `当前已加载项目规范（来源：${rules.sources.join('、')}，共 ${rules.chars} 字符` +
            `${rules.truncated ? '，已截断' : ''}）：\n\n${rules.section}`,
        );
        return;
      }

      case 'slash.compact': {
        await readyPromise;
        const sourceSid = msg.sessionId || currentSessionId;
        const rec = sourceSid ? history.get(sourceSid) : undefined;
        if (!rec || rec.messages.length === 0) {
          sendNotice('当前会话暂无对话历史，无需压缩。');
          return;
        }
        const items: string[] = [];
        for (const m of rec.messages.slice(-16)) {
          const cleaned = m.text.replace(/\s+/g, ' ').trim();
          if (!cleaned) continue;
          const role = m.role === 'user' ? '用户' : m.role === 'assistant' ? '助手' : '系统';
          items.push(`- [${role}] ${cleaned.length > 220 ? cleaned.slice(0, 219) + '…' : cleaned}`);
        }
        const summary = [
          `前序会话「${rec.title || rec.sessionId}」压缩摘要（共 ${rec.messages.length} 条消息）：`,
          ...items,
        ]
          .join('\n')
          .slice(0, 2400);
        const newSid = await createSession(false);
        pendingCompactSummary = { sessionId: newSid, summary };
        sendNotice(
          `已压缩前序 ${rec.messages.length} 条消息并开启新会话，下一条发送将自动附带上下文摘要：\n\n${summary}`,
        );
        return;
      }

      case 'rollback.session': {
        const sid = msg.sessionId || currentSessionId;
        if (!sid) {
          sendNotice('当前无活动会话，无法回滚。');
          return;
        }
        const report = await request<SessionRollbackResult>(METHODS.SessionRollback, {
          sessionId: sid,
        });
        const summary = formatRollbackReport(report, { workspaceRoot: activeWorkspaceRoot });
        sendNotice(summary.detail ? `${summary.headline}\n${summary.detail}` : summary.headline);
        return;
      }

      case 'trust.list': {
        const res = await request<TrustListResult>(METHODS.TrustList, {});
        sendClient({ kind: 'event', method: 'trust.loaded', params: { rules: res?.rules ?? [] } });
        return;
      }

      case 'trust.clear': {
        await request(METHODS.TrustClear, {});
        sendClient({ kind: 'event', method: 'trust.loaded', params: { rules: [] } });
        return;
      }

      case 'memory.list': {
        await refreshMemoryList();
        return;
      }

      case 'memory.update': {
        await request(METHODS.MemoryUpdate, {
          id: msg.memoryId ?? '',
          text: msg.memoryText ?? '',
        });
        await refreshMemoryList();
        return;
      }

      case 'memory.delete': {
        await request(METHODS.MemoryDelete, { id: msg.memoryId ?? '' });
        await refreshMemoryList();
        return;
      }

      case 'memory.clear': {
        await request(METHODS.MemoryClear, {});
        await refreshMemoryList();
        return;
      }

      case 'worktree.diff': {
        const sid = msg.sessionId || currentSessionId;
        if (!sid) return;
        const res = await request<WorktreeDiffResult>(METHODS.WorktreeDiff, { sessionId: sid });
        const summary =
          res.files.length > 0
            ? `隔离分支 ${res.branch} 相对 ${res.baseCommit.slice(0, 8)} 共有 ` +
              `${res.files.length} 个改动文件（+${res.totalAdditions} / -${res.totalDeletions}）：\n` +
              res.files
                .map((f) => `- [${f.status}] ${f.path} (+${f.additions}/-${f.deletions})`)
                .join('\n')
            : `隔离分支 ${res.branch} 目前尚无相对基线的新增改动。`;
        sendNotice(summary);
        return;
      }

      case 'worktree.merge': {
        const sid = msg.sessionId || currentSessionId;
        if (!sid) return;
        const strategy: WorktreeMergeStrategy = msg.strategy === 'merge' ? 'merge' : 'squash';
        const res = await request<WorktreeMergeResult>(METHODS.WorktreeMerge, {
          sessionId: sid,
          strategy,
          cleanup: true,
        });
        if (res.ok && res.cleanedUp) {
          const entry = activeSessions.get(sid);
          if (entry) {
            entry.worktree = null;
            entry.updatedAt = nextSessionTs();
          }
          if (sid === currentSessionId) {
            currentWorktree = null;
            sendClient({ kind: 'event', method: 'worktree.info', params: { worktree: null } });
          }
          emitSessionsList();
        } else if (!res.ok && res.conflictFiles.length > 0) {
          const entry = activeSessions.get(sid);
          if (entry?.worktree) {
            entry.worktree = { ...entry.worktree, status: 'conflict' };
            entry.updatedAt = nextSessionTs();
          }
          if (sid === currentSessionId && currentWorktree) {
            currentWorktree = { ...currentWorktree, status: 'conflict' };
            sendClient({
              kind: 'event',
              method: 'worktree.info',
              params: { worktree: currentWorktree },
            });
          }
          emitSessionsList();
        }
        sendNotice(res.message);
        await refreshWorktreeList().catch(() => {});
        return;
      }

      case 'worktree.discard': {
        const sid = msg.sessionId || currentSessionId;
        if (!sid) return;
        const res = await request<WorktreeDiscardResult>(METHODS.WorktreeDiscard, {
          sessionId: sid,
        });
        const entry = activeSessions.get(sid);
        if (entry) {
          entry.worktree = null;
          entry.updatedAt = nextSessionTs();
        }
        if (sid === currentSessionId) {
          currentWorktree = null;
          sendClient({ kind: 'event', method: 'worktree.info', params: { worktree: null } });
        }
        emitSessionsList();
        sendNotice(res.message);
        await refreshWorktreeList().catch(() => {});
        return;
      }

      case 'worktree.list': {
        await refreshWorktreeList();
        return;
      }

      case 'model.quickSwitch': {
        const target = typeof msg.model === 'string' ? msg.model.trim() : '';
        if (!target) return;
        configStore.save({ model: target });
        const res = await request<ModelUpdateResult>(METHODS.ModelUpdate, { model: target });
        model = res.model;
        agent = res.agent;
        agentReason = res.agentReason;
        sendClient({
          kind: 'event',
          method: 'agent.info',
          params: { agent, agentReason, model, daemonVersion, worktreeSupported },
        });
        return;
      }

      case 'settings.get': {
        const cfg = configStore.load();
        const hasApiKey = Boolean(cfg.apiKey && cfg.apiKey.trim());
        const publicCfg = toPublicConfig(cfg, model);
        sendClient({
          kind: 'event',
          method: 'settings.loaded',
          params: {
            config: publicCfg,
            hasApiKey,
            ...modelCatalogPayload(
              publicCfg.model,
              publicCfg.baseURL,
              hasApiKey,
              publicCfg.provider,
            ),
          },
        });
        void refreshModelCatalog(cfg);
        return;
      }

      case 'settings.probeModels': {
        await probeModelCatalog(msg.probe ?? {});
        return;
      }

      case 'settings.apply': {
        await readyPromise;
        const raw = msg.settings ?? {};
        const patch = sanitizeSettingsPatch(raw);
        const next = configStore.save(patch);
        const targetModel = (next.model ?? '').trim() || model || 'deepseek-flash';
        const res = await request<ModelUpdateResult>(METHODS.ModelUpdate, {
          model: targetModel,
          apiKey: next.apiKey,
          baseURL: next.baseURL,
          provider: next.provider,
          temperature: next.temperature,
          maxToolRounds: next.maxToolRounds,
        });
        if (res && typeof res === 'object') {
          model = typeof res.model === 'string' && res.model ? res.model : targetModel;
          if (res.agent === 'real' || res.agent === 'mock') agent = res.agent;
          agentReason = res.agentReason;
        } else {
          model = targetModel;
        }
        if (
          raw.baseURL !== undefined ||
          raw.apiKey !== undefined ||
          raw.clearApiKey === true ||
          raw.provider !== undefined
        ) {
          catalogCache = undefined;
          void refreshModelCatalog(next, true);
        }
        sendClient({
          kind: 'event',
          method: 'settings.applied',
          params: { restartNeeded: false },
        });
        sendClient({
          kind: 'event',
          method: 'agent.info',
          params: { agent, agentReason, model, daemonVersion, worktreeSupported },
        });
        return;
      }

      case 'models.quickList': {
        const cfg = configStore.load();
        const hasApiKey = Boolean(cfg.apiKey && cfg.apiKey.trim());
        const publicCfg = toPublicConfig(cfg, model);
        const preset = getModelPreset(detectModelPreset(publicCfg.baseURL, publicCfg.provider));
        sendClient({
          kind: 'event',
          method: 'models.quickList',
          params: {
            current: publicCfg.model || model || '',
            providerLabel: preset?.label || '自定义',
            ...modelCatalogPayload(
              publicCfg.model,
              publicCfg.baseURL,
              hasApiKey,
              publicCfg.provider,
            ),
          },
        });
        void refreshModelCatalog(cfg);
        return;
      }

      case 'web.workspace.pick': {
        try {
          const picked = opts.pickWorkspaceDir
            ? await opts.pickWorkspaceDir()
            : await pickLocalDirectory();
          sendClient({
            kind: 'event',
            method: 'web.workspace.picked',
            params: picked ? { path: picked } : { cancelled: true },
          });
        } catch (err) {
          sendClient({
            kind: 'event',
            method: 'web.workspace.picked',
            params: {
              cancelled: true,
              error: err instanceof Error ? err.message : String(err),
            },
          });
        }
        return;
      }

      case 'web.workspace.select': {
        const rawPath = typeof msg.path === 'string' ? msg.path.trim() : '';
        if (!rawPath) {
          sendNotice('请输入有效的工作区文件夹路径');
          return;
        }
        const candidate = path.resolve(rawPath);
        try {
          const st = fs.statSync(candidate);
          if (!st.isDirectory()) {
            sendNotice(`目标路径不是文件夹：${rawPath}`);
            return;
          }
        } catch {
          sendNotice(`工作区路径不存在或无法访问：${rawPath}`);
          return;
        }
        const resolved = canonicalize(candidate);
        if (opts.onWorkspaceSelect) {
          const updated = opts.onWorkspaceSelect(resolved);
          activeWorkspaceRoot = updated.workspaceRoot;
          roots.length = 0;
          roots.push(...updated.workspaceRoots);
          recentWorkspaces = updated.recentWorkspaces;
        } else {
          activeWorkspaceRoot = resolved;
          if (!roots.some((r) => canonicalize(r) === resolved)) {
            roots.push(resolved);
          }
          const name = path.basename(resolved) || resolved;
          recentWorkspaces = [
            { path: resolved, name, lastUsedAt: Date.now() },
            ...recentWorkspaces.filter((w) => w.path !== resolved),
          ].slice(0, 10);
        }
        sendClient({
          kind: 'event',
          method: 'web.workspace.changed',
          params: {
            workspaceRoot: activeWorkspaceRoot,
            workspaceName: path.basename(activeWorkspaceRoot) || activeWorkspaceRoot,
            workspaces: recentWorkspaces,
          },
        });
        emitFileListFor('.');
        await emitGitStatus();
        await emitServicesStatus();
        return;
      }

      case 'web.fs.list': {
        const rawDir = typeof msg.dir === 'string' && msg.dir.trim() ? msg.dir.trim() : '.';
        emitFileListFor(rawDir);
        return;
      }

      case 'web.fs.read': {
        const rawPath = typeof msg.path === 'string' ? msg.path.trim() : '';
        if (!rawPath) {
          sendNotice('缺少文件路径');
          return;
        }
        let resolved: string;
        let root: string;
        try {
          ({ root, resolved } = resolveSafePath(rawPath));
        } catch (err) {
          sendNotice(`无法读取文件：${err instanceof Error ? err.message : String(err)}`);
          return;
        }
        let st: fs.Stats;
        try {
          st = fs.statSync(resolved);
          if (!st.isFile()) {
            sendNotice(`目标不是普通文件：${rawPath}`);
            return;
          }
        } catch (err) {
          sendNotice(`无法读取文件：${err instanceof Error ? err.message : String(err)}`);
          return;
        }
        const relPath = toRelPosix(root, resolved) || path.basename(resolved);
        const ext = path.extname(resolved).toLowerCase();
        const mimeType = IMAGE_EXT_MIME[ext];
        if (mimeType) {
          if (st.size > MAX_FS_IMAGE_BYTES) {
            sendNotice(`图片文件超过 2MB 预览上限，无法直接预览：${relPath}`);
            return;
          }
          try {
            const content = fs.readFileSync(resolved).toString('base64');
            sendClient({
              kind: 'event',
              method: 'web.fs.content',
              params: {
                path: relPath,
                content,
                truncated: false,
                isImage: true,
                mimeType,
              },
            });
          } catch (err) {
            sendNotice(`无法读取图片：${err instanceof Error ? err.message : String(err)}`);
          }
          return;
        }
        try {
          const read = readTextCapped(resolved, MAX_FS_READ_BYTES);
          sendClient({
            kind: 'event',
            method: 'web.fs.content',
            params: {
              path: relPath,
              content: read.content,
              truncated: read.truncated,
            },
          });
        } catch (err) {
          sendNotice(`无法读取文件：${err instanceof Error ? err.message : String(err)}`);
        }
        return;
      }

      case 'web.git.status': {
        await emitGitStatus();
        return;
      }

      case 'web.git.diff': {
        const rawPath = typeof msg.path === 'string' ? msg.path.trim() : '';
        if (!rawPath) {
          try {
            const { stdout } = await execFileAsync('git', ['diff'], {
              cwd: activeWorkspaceRoot,
              windowsHide: true,
              maxBuffer: MAX_GIT_BUFFER_BYTES,
            });
            const diff =
              stdout.length > MAX_GIT_DIFF_CHARS ? stdout.slice(0, MAX_GIT_DIFF_CHARS) : stdout;
            sendClient({
              kind: 'event',
              method: 'web.git.diff',
              params: { path: '', diff },
            });
          } catch {
            sendClient({
              kind: 'event',
              method: 'web.git.diff',
              params: { path: '', diff: '' },
            });
          }
          return;
        }
        if (rawPath.startsWith('-')) {
          sendNotice('无效的文件路径：路径不能以 "-" 开头');
          return;
        }
        let resolved: string;
        let root: string;
        try {
          ({ root, resolved } = resolveSafePath(rawPath));
        } catch (err) {
          sendNotice(`无法获取 Diff：${err instanceof Error ? err.message : String(err)}`);
          return;
        }
        const relPath = toRelPosix(root, resolved);
        if (!relPath || relPath.startsWith('-') || relPath.startsWith('..')) {
          sendNotice('无效的 Diff 目标路径');
          return;
        }
        let diff: string;
        try {
          const res = await execFileAsync('git', ['diff', '--', relPath], {
            cwd: activeWorkspaceRoot,
            windowsHide: true,
            maxBuffer: MAX_GIT_BUFFER_BYTES,
          });
          diff = res.stdout;
          if (!diff) {
            const staged = await execFileAsync('git', ['diff', '--cached', '--', relPath], {
              cwd: activeWorkspaceRoot,
              windowsHide: true,
              maxBuffer: MAX_GIT_BUFFER_BYTES,
            });
            diff = staged.stdout;
          }
        } catch {
          diff = '';
        }
        let oldContent: string | undefined;
        let newContent: string | undefined;
        if (!diff) {
          try {
            const st = fs.statSync(resolved);
            if (st.isFile()) {
              const read = readTextCapped(resolved, MAX_FS_READ_BYTES);
              oldContent = '';
              newContent = read.content;
              diff = buildUntrackedDiff(relPath, read.content);
            }
          } catch {
            /* 文件可能已删除或不可读 */
          }
        }
        if (diff.length > MAX_GIT_DIFF_CHARS) {
          diff = diff.slice(0, MAX_GIT_DIFF_CHARS);
        }
        sendClient({
          kind: 'event',
          method: 'web.git.diff',
          params: {
            path: relPath,
            diff,
            ...(oldContent !== undefined ? { oldContent } : {}),
            ...(newContent !== undefined ? { newContent } : {}),
          },
        });
        return;
      }

      case 'web.trajectory.summary': {
        const sid = (typeof msg.sessionId === 'string' && msg.sessionId.trim()) || currentSessionId;
        if (!sid || !isDaemonOpen()) {
          sendClient({
            kind: 'event',
            method: 'web.trajectory.summary',
            params: { summary: emptyUsageSummary() },
          });
          return;
        }
        try {
          const traj = await request<TrajectoryListResult>(METHODS.TrajectoryList, {
            sessionId: sid,
          });
          const summary = summarizeTrajectory(traj?.records ?? []);
          sendClient({
            kind: 'event',
            method: 'web.trajectory.summary',
            params: { summary },
          });
        } catch {
          sendClient({
            kind: 'event',
            method: 'web.trajectory.summary',
            params: { summary: emptyUsageSummary() },
          });
        }
        return;
      }

      case 'web.services.status': {
        await emitServicesStatus();
        return;
      }

      case 'web.hooks.reload': {
        if (!isDaemonOpen()) {
          sendNotice('Daemon 未连接，无法重载声明式钩子');
          return;
        }
        try {
          const res = await request<HooksReloadResult>(METHODS.HooksReload, {});
          const warnPart =
            res.warnings && res.warnings.length > 0 ? `（告警 ${res.warnings.length} 条）` : '';
          sendNotice(`已重载声明式钩子：${res.count} 条${warnPart}`);
        } catch (err) {
          sendNotice(`重载声明式钩子失败：${err instanceof Error ? err.message : String(err)}`);
        }
        await emitServicesStatus();
        return;
      }

      case 'web.verify.run': {
        const harness = loadHarnessConfig(activeWorkspaceRoot);
        const allSpecs = detectVerifyCommands(activeWorkspaceRoot, harness.config);
        const requested = Array.isArray(msg.checks)
          ? msg.checks
              .filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
              .map((c) => c.trim())
          : [];
        const specs =
          requested.length > 0 ? allSpecs.filter((s) => requested.includes(s.name)) : allSpecs;
        const { sandbox } = detectSandbox(roots);
        const results: VerifyCheckResult[] = [];
        for (const spec of specs) {
          const policy = evaluateCommandPolicy(spec.command, {});
          if (!policy.allowed || !isDevModeAutoApprovable(spec.command)) {
            results.push({
              name: spec.name,
              command: spec.command,
              ok: false,
              exitCode: -1,
              durationMs: 0,
              output: '非安全只读/验证命令，已拒绝在工作台一键直跑，请在对话中经审批执行',
            });
            continue;
          }
          const run = await executeCommand(spec.command, activeWorkspaceRoot, {
            sandbox,
            runner: opts.verifyRunner,
            timeoutMs: 60_000,
          });
          results.push({
            name: spec.name,
            command: spec.command,
            ok: run.ok,
            exitCode: run.ok ? 0 : 1,
            durationMs: run.durationMs,
            output: run.output,
          });
        }
        const ok = results.length > 0 && results.every((r) => r.ok);
        const digest = formatVerifyDigest(results);
        sendClient({
          kind: 'event',
          method: 'web.verify.result',
          params: { ok, results, digest },
        });
        return;
      }

      case 'web.trace.export': {
        const format: 'json' | 'markdown' = msg.format === 'json' ? 'json' : 'markdown';
        const sid = (typeof msg.sessionId === 'string' && msg.sessionId.trim()) || currentSessionId;
        let records: EventTrajectory[] = [];
        if (sid && isDaemonOpen()) {
          try {
            const traj = await request<TrajectoryListResult>(METHODS.TrajectoryList, {
              sessionId: sid,
            });
            records = Array.isArray(traj?.records) ? traj.records : [];
          } catch {
            records = [];
          }
        }
        const { filename, content } = formatTraceExport(sid, records, format);
        sendClient({
          kind: 'event',
          method: 'web.trace.exported',
          params: {
            sessionId: sid,
            format,
            filename,
            content,
            count: records.length,
          },
        });
        return;
      }

      default:
        return;
    }
  }

  clientWs.on('message', (data: RawData) => {
    let msg: BrowserMessage;
    try {
      const parsed = JSON.parse(data.toString());
      if (!parsed || typeof parsed !== 'object') return;
      msg = parsed as BrowserMessage;
    } catch {
      sendError('无效的客户端消息格式');
      return;
    }
    void handleClientMessage(msg).catch((err: unknown) => {
      sendError(err instanceof Error ? err.message : String(err));
    });
  });

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    rejectAllRpc(new Error('桥接已关闭'));
    if (daemonWs.readyState === WebSocket.OPEN || daemonWs.readyState === WebSocket.CONNECTING) {
      daemonWs.close();
    }
    // 历史索引是「先写 .tmp 再 rename」的异步串行队列：调用方的下一步往往就是删工作区目录，
    // 不等队列排空就会撞车 —— Windows 上表现为 ENOTEMPTY（目录刚被写入又立刻 rmdir）。
    await historyMemento.flush();
  }

  clientWs.on('close', () => void close());

  return { close };
}

function summarizeAttachments(attachments: Attachment[]): { label: string; imageId?: string }[] {
  const chips: { label: string; imageId?: string }[] = [];
  for (const a of attachments) {
    if (a.kind === 'file') {
      chips.push({
        label: (a.name || '文件') + (a.contentOmitted ? '（大文件，按需读取）' : ''),
      });
    } else if (a.kind === 'image') {
      chips.push({
        label: `🖼 ${a.name || '图片'}${a.sizeBytes ? `（${(a.sizeBytes / 1024).toFixed(0)} KB）` : ''}`,
        ...(a.clientId ? { imageId: a.clientId } : {}),
      });
    }
  }
  return chips.length > 6 ? [...chips.slice(0, 5), { label: `+${chips.length - 5}` }] : chips;
}

function parseGitStatusPorcelain(stdout: string): {
  branch: string;
  files: Array<{ status: string; path: string }>;
} {
  let branch = '';
  const files: Array<{ status: string; path: string }> = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    if (rawLine.startsWith('## ')) {
      const rest = rawLine.slice(3).trim();
      const noCommits =
        /^No commits yet on (.+)$/.exec(rest) ?? /^Initial commit on (.+)$/.exec(rest);
      if (noCommits) {
        branch = noCommits[1].trim();
      } else if (rest.startsWith('HEAD (')) {
        branch = 'HEAD';
      } else {
        branch = rest.split('...')[0].split(' ')[0].trim();
      }
      continue;
    }
    if (rawLine.length < 4) continue;
    const status = rawLine.slice(0, 2).trim() || rawLine.slice(0, 2);
    let filePath = rawLine.slice(3).trim();
    const arrowIdx = filePath.indexOf(' -> ');
    if (arrowIdx >= 0) {
      filePath = filePath.slice(arrowIdx + 4).trim();
    }
    if (filePath.startsWith('"') && filePath.endsWith('"') && filePath.length >= 2) {
      filePath = filePath.slice(1, -1);
    }
    if (filePath) {
      files.push({ status, path: filePath });
    }
  }
  return { branch, files };
}

function buildUntrackedDiff(relPath: string, content: string): string {
  const lines = content.split(/\r?\n/);
  const body = lines.map((l) => `+${l}`).join('\n');
  return `--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@\n${body}`;
}

function formatTraceExport(
  sessionId: string,
  records: readonly EventTrajectory[],
  format: 'json' | 'markdown',
): { filename: string; content: string } {
  const safeSid = (sessionId || 'session').replace(/[^a-zA-Z0-9._-]/g, '_');
  const exportedAt = new Date().toISOString();
  const summary = summarizeTrajectory(records);

  if (format === 'json') {
    return {
      filename: `codehelm-trace-${safeSid}.json`,
      content: JSON.stringify(
        {
          sessionId,
          exportedAt,
          count: records.length,
          summary,
          records,
        },
        null,
        2,
      ),
    };
  }

  const lines: string[] = [
    '# CodeHelm 执行轨迹审计报告',
    '',
    `- **会话 ID**：\`${sessionId || '(unknown)'}\``,
    `- **导出时间**：${exportedAt}`,
    `- **轨迹条目数**：${records.length}`,
    '',
    '## 用量与过程汇总',
    '',
    `- 模型调用：${summary.calls} 次`,
    `- 总 Token：${summary.estimated ? '≈ ' : ''}${formatTokens(summary.total)}` +
      `（Prompt ${formatTokens(summary.prompt)} / Completion ${formatTokens(summary.completion)}` +
      `${summary.cached > 0 ? ` / Cached ${formatTokens(summary.cached)}` : ''}）`,
    `- 工具调用：${summary.tools.calls} 次（失败 ${summary.tools.failures} 次` +
      `${summary.tools.avgMs !== null ? `，平均耗时 ${summary.tools.avgMs}ms` : ''}）`,
    `- 审批记录：请求 ${summary.approvals.requested} 次，拒绝 ${summary.approvals.denied} 次`,
    '',
    '## 执行时间线',
    '',
  ];

  if (records.length === 0) {
    lines.push('（当前会话暂无轨迹记录）');
  } else {
    for (const r of records) {
      const time = Number.isFinite(r.ts) ? new Date(r.ts).toISOString() : '';
      const meta: string[] = [];
      if (r.tool) meta.push(`tool=${r.tool}`);
      if (typeof r.ok === 'boolean') meta.push(r.ok ? 'PASS' : 'FAIL');
      if (typeof r.durationMs === 'number' && Number.isFinite(r.durationMs)) {
        meta.push(`${Math.round(r.durationMs)}ms`);
      }
      if (r.errorKind) meta.push(`error=${r.errorKind}`);
      if (r.tokens && typeof r.tokens.total === 'number') {
        meta.push(`tokens=${formatTokens(r.tokens.total)}`);
      }
      const metaSuffix = meta.length > 0 ? ` (${meta.join(', ')})` : '';
      lines.push(
        `- **#${r.step}** \`[${r.kind}]\`${metaSuffix} ${time ? `_${time}_ ` : ''}— ${r.detail}`,
      );
    }
  }

  return {
    filename: `codehelm-trace-${safeSid}.md`,
    content: lines.join('\n'),
  };
}

async function pickLocalDirectory(): Promise<string | null> {
  const timeout = 120_000;
  if (process.platform === 'win32') {
    const ps = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$f = New-Object System.Windows.Forms.FolderBrowserDialog',
      "$f.Description = 'Select CodeHelm Workspace Folder'",
      '$f.ShowNewFolderButton = $true',
      'if ($f.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($f.SelectedPath) }',
    ].join('; ');
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-STA', '-Command', ps],
      { timeout, windowsHide: true },
    );
    const trimmed = stdout.trim();
    return trimmed || null;
  }
  if (process.platform === 'darwin') {
    const { stdout } = await execFileAsync(
      'osascript',
      ['-e', 'POSIX path of (choose folder with prompt "Select CodeHelm Workspace Folder")'],
      { timeout },
    );
    const trimmed = stdout.trim();
    return trimmed || null;
  }
  const { stdout } = await execFileAsync(
    'zenity',
    ['--file-selection', '--directory', '--title=Select CodeHelm Workspace Folder'],
    { timeout },
  );
  const trimmed = stdout.trim();
  return trimmed || null;
}

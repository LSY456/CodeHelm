/**
 * 浏览器 ↔ 本地 Daemon 桥接层（Spec 004）。
 *
 * 运行在 Node 进程内（零 vscode 依赖），将单条浏览器 WebSocket 会话桥接到本地
 * CodeHelm Daemon 的 JSON-RPC 2.0 WebSocket，并复用扩展侧的会话历史、项目规范、
 * 图片校验与用量聚合逻辑，使浏览器端与 VSCode Webview 共享同一套消息契约。
 */
import * as path from 'path';
import { WebSocket, type RawData } from 'ws';
import {
  ERROR_CODES,
  EVENTS,
  METHODS,
  isJsonRpcNotification,
  isJsonRpcResponse,
  type Attachment,
  type EventMessageDelta,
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
import type { CommandRunner } from './tools';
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
import {
  WebSessionCoordinator,
  formatTraceExport,
  isActiveSessionStatus,
  summarizeAttachments,
  type ActiveSessionStatus,
  type ActiveSessionSummary,
} from './webSessionCoordinator';
import {
  applyLocalWorkspaceSelection,
  buildServicesStatusPayload,
  createMemoryConfigStore,
  listWorkspaceDirectory,
  pickLocalDirectory,
  queryGitDiff,
  queryGitStatus,
  queryWorkspaceMentions,
  readWorkspaceFilePreview,
  resolveWorkspaceFileMentions,
  runWorkspaceVerifyChecks,
  sanitizeSettingsPatch,
  toPublicConfig,
  validateWorkspaceDirectory,
  type WebBridgeConfig,
  type WebBridgeConfigStore,
} from './webWorkspaceOps';

export type { ActiveSessionStatus, ActiveSessionSummary, WebBridgeConfig, WebBridgeConfigStore };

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
  const sessions = new WebSessionCoordinator();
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

  function emitSessionsList(): void {
    sendClient({
      kind: 'event',
      method: 'web.sessions.updated',
      params: {
        currentSessionId,
        sessions: sessions.listActiveSessions(),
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
          sessions.ensureActiveSession(currentSessionId, {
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
    const outcome = sessions.applyDaemonNotification(n, currentSessionId);
    const { eventSid, isReplaying, isClosed, isBackground, shouldEmitSessions } = outcome;
    let rollbackNotice: { changed: number; sid: string } | undefined;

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
    sessions.registerCreatedSession(currentSessionId, res.title ?? '', currentWorktree);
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
    const entry = target ? sessions.get(target) : undefined;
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
      const seenPending = sessions.beginReplay(target);
      try {
        const resumed = await request<SessionResumeResult>(METHODS.SessionResume, {
          sessionId: target,
          lastSeq: 0,
        });
        if (resumed && typeof resumed === 'object') {
          const applied = sessions.applyResumedSession(
            entry,
            resumed,
            seenPending,
            Boolean(history.get(target)?.endedAt),
          );
          for (const evt of applied.pendingEvents) {
            sendClient({ kind: 'event', method: evt.method, params: evt.params });
          }
          if (applied.worktreeChanged) {
            currentWorktree = applied.worktree;
            sendClient({
              kind: 'event',
              method: 'worktree.info',
              params: { worktree: currentWorktree },
            });
          }
        }
      } catch {
        // 第三方或陈旧 daemon 不支持 session.resume 时降级：保留本地已缓存的挂起补丁卡片
        for (const patch of sessions.getFallbackPendingPatches(target, seenPending)) {
          sendClient({
            kind: 'event',
            method: EVENTS.FilePatchPending,
            params: patch,
          });
        }
      } finally {
        sessions.endReplay(target, seenPending);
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
  // 工程工作台事件推送（复用 webWorkspaceOps）
  // ---------------------------------------------------------------------------
  function emitFileListFor(rawDir: string): void {
    const res = listWorkspaceDirectory(activeWorkspaceRoot, roots, rawDir);
    if (!res.ok) {
      sendNotice(res.notice);
      return;
    }
    sendClient({
      kind: 'event',
      method: 'web.fs.listed',
      params: { dir: res.dir, entries: res.entries },
    });
  }

  async function emitGitStatus(): Promise<void> {
    const status = await queryGitStatus(activeWorkspaceRoot);
    sendClient({
      kind: 'event',
      method: 'web.git.status',
      params: status,
    });
  }

  async function emitServicesStatus(): Promise<void> {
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
    sendClient({
      kind: 'event',
      method: 'web.services.status',
      params: buildServicesStatusPayload({
        activeWorkspaceRoot,
        roots,
        daemonSnapshot,
        worktreeSupported,
        agent,
        model,
      }),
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
            sessions: sessions.listActiveSessions(),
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
        const mentionAttachments = resolveWorkspaceFileMentions(
          activeWorkspaceRoot,
          roots,
          msg.mentions,
        );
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
          sessions.touchForSend(targetSid, prompt);
        }
        await request(METHODS.SessionSend, {
          sessionId: targetSid,
          prompt,
          attachments,
          planMode: !!msg.planMode,
          ...(msg.devMode ? { devMode: true } : {}),
        });
        if (targetSid && sessions.markRunningIfInactive(targetSid)) {
          emitSessionsList();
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
        const entry = target ? sessions.get(target) : undefined;
        if (!entry) {
          sendError(`会话不存在或已关闭：${target || '(空)'}`);
          return;
        }
        if (isActiveSessionStatus(entry.status) && isDaemonOpen()) {
          await request(METHODS.SessionCancel, { sessionId: target }).catch(() => {});
        }
        sessions.closeSession(target);

        if (target !== currentSessionId) {
          emitSessionsList();
          return;
        }

        const remaining = sessions.listActiveSessions();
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
          sessions.getPendingApprovalSessionId(msg.approvalId) ||
          currentSessionId;
        try {
          await request(METHODS.ApprovalRespond, {
            sessionId: sid,
            approvalId: msg.approvalId,
            approved: !!msg.approved,
            trust: msg.trust,
          });
          sessions.resolvePendingApproval(msg.approvalId, sid);
          emitSessionsList();
        } catch (err) {
          const code = (err as { code?: number } | null)?.code;
          if (code === ERROR_CODES.Expired || code === ERROR_CODES.NotFound) {
            sessions.resolvePendingApproval(msg.approvalId, sid);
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
          sessions.getPendingPlanSessionId(msg.planId) ||
          currentSessionId;
        try {
          await request(METHODS.PlanRespond, {
            sessionId: sid,
            planId: msg.planId,
            approved: !!msg.approved,
            note: msg.note,
          });
          sessions.resolvePendingPlan(msg.planId, sid);
          emitSessionsList();
        } catch (err) {
          const code = (err as { code?: number } | null)?.code;
          if (code === ERROR_CODES.Expired || code === ERROR_CODES.NotFound) {
            sessions.resolvePendingPlan(msg.planId, sid);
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
          sessions.getPendingPatchSessionId(msg.patchId) ||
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
            sessions.resolvePendingPatch(msg.patchId, sid);
            emitSessionsList();
          }
          throw err;
        }
        return;
      }

      case 'patch.openDiff': {
        if (!msg.patchId) return;
        const patch = sessions.getPendingPatch(msg.patchId);
        if (!patch) {
          sendNotice('该补丁已过期或不存在，无法打开 Diff 预览。');
          return;
        }
        sendClient({ kind: 'event', method: 'web.diff.open', params: patch });
        return;
      }

      case 'mention.query': {
        const query = typeof msg.query === 'string' ? msg.query : '';
        const items = await queryWorkspaceMentions(activeWorkspaceRoot, query);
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
          sessions.updateWorktree(sid, null);
          if (sid === currentSessionId) {
            currentWorktree = null;
            sendClient({ kind: 'event', method: 'worktree.info', params: { worktree: null } });
          }
          emitSessionsList();
        } else if (!res.ok && res.conflictFiles.length > 0) {
          sessions.markWorktreeConflict(sid);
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
        sessions.updateWorktree(sid, null);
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
        const validated = validateWorkspaceDirectory(rawPath);
        if (!validated.ok) {
          sendNotice(validated.notice);
          return;
        }
        const { resolved } = validated;
        if (opts.onWorkspaceSelect) {
          const updated = opts.onWorkspaceSelect(resolved);
          activeWorkspaceRoot = updated.workspaceRoot;
          roots.length = 0;
          roots.push(...updated.workspaceRoots);
          recentWorkspaces = updated.recentWorkspaces;
        } else {
          activeWorkspaceRoot = resolved;
          recentWorkspaces = applyLocalWorkspaceSelection(roots, recentWorkspaces, resolved);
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
        const res = readWorkspaceFilePreview(activeWorkspaceRoot, roots, rawPath);
        if (!res.ok) {
          sendNotice(res.notice);
          return;
        }
        sendClient({
          kind: 'event',
          method: 'web.fs.content',
          params: res.payload,
        });
        return;
      }

      case 'web.git.status': {
        await emitGitStatus();
        return;
      }

      case 'web.git.diff': {
        const rawPath = typeof msg.path === 'string' ? msg.path.trim() : '';
        const res = await queryGitDiff(activeWorkspaceRoot, roots, rawPath);
        if (!res.ok) {
          sendNotice(res.notice);
          return;
        }
        sendClient({
          kind: 'event',
          method: 'web.git.diff',
          params: res.payload,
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
        const result = await runWorkspaceVerifyChecks(
          activeWorkspaceRoot,
          roots,
          msg.checks,
          opts.verifyRunner,
        );
        sendClient({
          kind: 'event',
          method: 'web.verify.result',
          params: result,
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

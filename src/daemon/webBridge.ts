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
  type EventFilePatchPending,
  type EventFilePatchResult,
  type EventMessageDelta,
  type EventSessionEnded,
  type EventSessionStarted,
  type InitializeResult,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type MemoryListResult,
  type ModelUpdateResult,
  type SessionCreateResult,
  type SessionRollbackResult,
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
import { formatTokens, summarizeTrajectory } from '../usageSummary';
import { formatRollbackReport } from '../rollbackReport';
import { assertPathInside, assertPathInsideAny } from './paths';
import { globFiles, readTextCapped } from './tools';

export interface WebBridgeOptions {
  daemonPort: number;
  daemonToken: string;
  workspaceRoot: string;
  workspaceRoots?: string[];
  locale?: string;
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
}

const RPC_TIMEOUT_MS = 15_000;
const MAX_MENTION_FILE_BYTES = 200_000;
const MAX_MENTION_RESULTS = 20;

export function attachWebBridge(clientWs: WebSocket, opts: WebBridgeOptions): { close(): void } {
  const roots = opts.workspaceRoots?.length ? opts.workspaceRoots : [opts.workspaceRoot];
  const history = new SessionHistoryStore(
    new FileMemento(path.join(opts.workspaceRoot, '.codehelm', 'history.json')),
  );
  const pendingPatches = new Map<string, EventFilePatchPending>();
  let pendingCompactSummary: { sessionId: string; summary: string } | undefined;
  let currentSessionId = '';
  let currentWorktree: WorktreeInfo | null = null;
  let agent: 'mock' | 'real' | undefined;
  let agentReason: 'no-api-key' | 'forced-mock' | undefined;
  let model: string | undefined;
  let daemonVersion: string | undefined;
  let worktreeSupported = false;
  let closed = false;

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
        const initRes = await request<InitializeResult & { model?: string }>(METHODS.Initialize, {
          workspaceRoot: opts.workspaceRoot,
          ...(opts.workspaceRoots?.length ? { workspaceRoots: opts.workspaceRoots } : {}),
          client: { name: 'codehelm-web', version: '1.0' },
        });
        agent = initRes.agent;
        agentReason = initRes.agentReason;
        model = initRes.model;
        daemonVersion = initRes.daemonVersion;
        worktreeSupported = !!initRes.capabilities?.worktree;
        if (initRes.sessionId) {
          currentSessionId = initRes.sessionId;
        } else {
          const created = await request<SessionCreateResult>(METHODS.SessionCreate, {});
          currentSessionId = created.sessionId;
          currentWorktree = created.worktree ?? null;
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
  // Daemon 通知转发与历史落盘
  // ---------------------------------------------------------------------------
  function handleDaemonNotification(n: JsonRpcNotification): void {
    const { method, params } = n;
    let rollbackNotice: { changed: number; sid: string } | undefined;

    if (method === EVENTS.FilePatchPending) {
      const p = params as EventFilePatchPending;
      if (p?.patchId) pendingPatches.set(p.patchId, p);
    } else if (method === EVENTS.FilePatchResult) {
      const r = params as EventFilePatchResult;
      if (r?.patchId) pendingPatches.delete(r.patchId);
    } else if (method === EVENTS.SessionEnded) {
      pendingPatches.clear();
    }

    const sid = (params as { sessionId?: string } | null)?.sessionId;
    if (sid) {
      switch (method) {
        case EVENTS.SessionStarted:
          history.startSession(sid, (params as EventSessionStarted).title);
          break;
        case EVENTS.MessageDelta:
          history.appendAssistantDelta(sid, (params as EventMessageDelta).delta);
          break;
        case EVENTS.MessageDone:
          history.finishAssistant(sid);
          break;
        case EVENTS.SessionEnded: {
          history.endSession(sid);
          const changed = (params as EventSessionEnded).changedFiles;
          if (typeof changed === 'number' && changed > 0) {
            rollbackNotice = { changed, sid };
          }
          break;
        }
        default:
          break;
      }
    }

    sendClient({ kind: 'event', method, params });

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
    pendingPatches.clear();
    sendClient({
      kind: 'session.reset',
      sessionId: currentSessionId,
      reason: 'new',
      worktree: currentWorktree,
    });
    return currentSessionId;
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
          roots.length > 1
            ? assertPathInsideAny(roots, m.path).resolved
            : assertPathInside(opts.workspaceRoot, m.path);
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
            agent,
            agentReason,
            model,
            daemonVersion,
            worktreeSupported,
            worktreeDefault: false,
            worktree: currentWorktree,
            locale: opts.locale || 'zh-cn',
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
          (!pendingCompactSummary.sessionId || pendingCompactSummary.sessionId === currentSessionId)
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

        if (currentSessionId) history.appendUser(currentSessionId, prompt);
        await request(METHODS.SessionSend, {
          sessionId: currentSessionId,
          prompt,
          attachments,
          planMode: !!msg.planMode,
          ...(msg.devMode ? { devMode: true } : {}),
        });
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

      case 'approval.respond': {
        if (!msg.approvalId) return;
        try {
          await request(METHODS.ApprovalRespond, {
            sessionId: currentSessionId,
            approvalId: msg.approvalId,
            approved: !!msg.approved,
            trust: msg.trust,
          });
        } catch (err) {
          const code = (err as { code?: number } | null)?.code;
          if (code === ERROR_CODES.Expired || code === ERROR_CODES.NotFound) {
            sendClient({
              kind: 'event',
              method: 'approval.expired',
              params: { approvalId: msg.approvalId },
            });
          } else {
            throw err;
          }
        }
        return;
      }

      case 'plan.respond': {
        if (!msg.planId) return;
        try {
          await request(METHODS.PlanRespond, {
            sessionId: currentSessionId,
            planId: msg.planId,
            approved: !!msg.approved,
            note: msg.note,
          });
        } catch (err) {
          const code = (err as { code?: number } | null)?.code;
          if (code === ERROR_CODES.Expired || code === ERROR_CODES.NotFound) {
            sendClient({
              kind: 'event',
              method: 'plan.expired',
              params: { planId: msg.planId },
            });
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
        await request(METHODS.FilePatchRespond, {
          sessionId: currentSessionId,
          patchId: msg.patchId,
          accept: msg.kind !== 'patch.reject',
          ...(msg.kind === 'patch.applyEdited' && typeof msg.content === 'string'
            ? { content: msg.content }
            : {}),
        });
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
        const found = await globFiles(opts.workspaceRoot, [], '*', { maxResults: 200 });
        const items: Array<{
          id: string;
          kind: 'file';
          label: string;
          detail: string;
          path: string;
        }> = [];
        for (const abs of found.files) {
          const rel = path.relative(opts.workspaceRoot, abs).replace(/\\/g, '/');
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
                  `- **用量汇总**: ${s.estimated ? '约 ' : ''}${formatTokens(s.total)} token${cachedNote} · ${s.calls} 次模型调用 · ${s.tools.calls} 次工具执行`,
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
        const rules = loadProjectRulesSection(opts.workspaceRoot);
        if (!rules) {
          sendNotice(
            '当前工作区暂未配置项目规范。\n可在工作区根目录创建 `AGENTS.md` 或 `.codehelm/rules.md`。',
          );
          return;
        }
        sendNotice(
          `当前已加载项目规范（来源：${rules.sources.join('、')}，共 ${rules.chars} 字符${rules.truncated ? '，已截断' : ''}）：\n\n${rules.section}`,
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
        const summary = formatRollbackReport(report, { workspaceRoot: opts.workspaceRoot });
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
            ? `隔离分支 ${res.branch} 相对 ${res.baseCommit.slice(0, 8)} 共有 ${res.files.length} 个改动文件（+${res.totalAdditions} / -${res.totalDeletions}）：\n` +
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
        if (res.ok && res.cleanedUp && sid === currentSessionId) {
          currentWorktree = null;
          sendClient({ kind: 'event', method: 'worktree.info', params: { worktree: null } });
        } else if (
          !res.ok &&
          res.conflictFiles.length > 0 &&
          sid === currentSessionId &&
          currentWorktree
        ) {
          currentWorktree = { ...currentWorktree, status: 'conflict' };
          sendClient({
            kind: 'event',
            method: 'worktree.info',
            params: { worktree: currentWorktree },
          });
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
        if (sid === currentSessionId) {
          currentWorktree = null;
          sendClient({ kind: 'event', method: 'worktree.info', params: { worktree: null } });
        }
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

  function close(): void {
    if (closed) return;
    closed = true;
    rejectAllRpc(new Error('桥接已关闭'));
    if (daemonWs.readyState === WebSocket.OPEN || daemonWs.readyState === WebSocket.CONNECTING) {
      daemonWs.close();
    }
  }

  clientWs.on('close', close);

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

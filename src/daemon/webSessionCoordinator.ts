import {
  EVENTS,
  type Attachment,
  type EventApprovalRequest,
  type EventFilePatchPending,
  type EventFilePatchResult,
  type EventPlanRequest,
  type EventSessionEnded,
  type EventSessionStarted,
  type EventTrajectory,
  type JsonRpcNotification,
  type SessionResumeResult,
  type WorktreeInfo,
} from '../../shared/protocol';
import { formatTokens, summarizeTrajectory } from '../usageSummary';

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

export interface DaemonNotificationOutcome {
  eventSid: string;
  isReplaying: boolean;
  isClosed: boolean;
  isBackground: boolean;
  shouldEmitSessions: boolean;
}

export interface ResumedSessionEffect {
  pendingEvents: Array<{ method: string; params: unknown }>;
  worktreeChanged: boolean;
  worktree: WorktreeInfo | null;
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

export function isActiveSessionStatus(status: ActiveSessionStatus): boolean {
  return (
    status === 'running' ||
    status === 'pending_approval' ||
    status === 'pending_patch' ||
    status === 'pending_plan'
  );
}

export function isPendingSessionStatus(status: ActiveSessionStatus): boolean {
  return status === 'pending_approval' || status === 'pending_patch' || status === 'pending_plan';
}

export function summarizeSessionTitle(raw: string): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  return cleaned.length > 48 ? `${cleaned.slice(0, 47)}…` : cleaned;
}

export function summarizeAttachments(
  attachments: Attachment[],
): { label: string; imageId?: string }[] {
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

export function formatTraceExport(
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

export class WebSessionCoordinator {
  private readonly activeSessions = new Map<string, ActiveSessionSummary>();
  private readonly closedSessions = new Set<string>();
  private readonly pendingPatches = new Map<string, EventFilePatchPending>();
  private readonly pendingApprovals = new Map<string, { sessionId: string }>();
  private readonly pendingPlans = new Map<string, { sessionId: string }>();
  private replayingSessionId = '';
  private replayedPendingKeys: Set<string> | null = null;
  private lastSessionTs = 0;

  nextSessionTs(): number {
    const now = Date.now();
    this.lastSessionTs = now > this.lastSessionTs ? now : this.lastSessionTs + 1;
    return this.lastSessionTs;
  }

  get(sid: string): ActiveSessionSummary | undefined {
    return this.activeSessions.get(sid);
  }

  getPendingPatch(patchId: string): EventFilePatchPending | undefined {
    return this.pendingPatches.get(patchId);
  }

  getPendingApprovalSessionId(approvalId: string): string | undefined {
    return this.pendingApprovals.get(approvalId)?.sessionId;
  }

  getPendingPlanSessionId(planId: string): string | undefined {
    return this.pendingPlans.get(planId)?.sessionId;
  }

  getPendingPatchSessionId(patchId: string): string | undefined {
    return this.pendingPatches.get(patchId)?.sessionId;
  }

  countPendingForSession(sid: string): number {
    let count = 0;
    for (const p of this.pendingPatches.values()) {
      if (p.sessionId === sid) count += 1;
    }
    for (const a of this.pendingApprovals.values()) {
      if (a.sessionId === sid) count += 1;
    }
    for (const pl of this.pendingPlans.values()) {
      if (pl.sessionId === sid) count += 1;
    }
    return count;
  }

  clearPendingForSession(sid: string): void {
    for (const [id, p] of this.pendingPatches) {
      if (p.sessionId === sid) this.pendingPatches.delete(id);
    }
    for (const [id, a] of this.pendingApprovals) {
      if (a.sessionId === sid) this.pendingApprovals.delete(id);
    }
    for (const [id, pl] of this.pendingPlans) {
      if (pl.sessionId === sid) this.pendingPlans.delete(id);
    }
  }

  ensureActiveSession(
    sid: string,
    patch?: Partial<Omit<ActiveSessionSummary, 'sessionId'>>,
  ): ActiveSessionSummary {
    let entry = this.activeSessions.get(sid);
    if (!entry) {
      entry = {
        sessionId: sid,
        title: patch?.title ?? '',
        status: patch?.status ?? 'idle',
        worktree: patch?.worktree ?? null,
        pendingCount: patch?.pendingCount ?? this.countPendingForSession(sid),
        updatedAt: patch?.updatedAt ?? this.nextSessionTs(),
      };
      this.activeSessions.set(sid, entry);
    } else if (patch) {
      if (patch.title !== undefined) entry.title = patch.title;
      if (patch.status !== undefined) entry.status = patch.status;
      if (patch.worktree !== undefined) entry.worktree = patch.worktree;
      if (patch.pendingCount !== undefined) entry.pendingCount = patch.pendingCount;
      entry.updatedAt = patch.updatedAt ?? this.nextSessionTs();
    }
    return entry;
  }

  registerCreatedSession(sid: string, title: string, worktree: WorktreeInfo | null): void {
    this.closedSessions.delete(sid);
    this.ensureActiveSession(sid, {
      title: title ? summarizeSessionTitle(title) : '',
      status: 'idle',
      worktree,
      pendingCount: 0,
    });
  }

  touchForSend(sid: string, prompt: string): void {
    const entry = this.ensureActiveSession(sid);
    if (!entry.title && prompt) {
      entry.title = summarizeSessionTitle(prompt);
    }
    entry.updatedAt = this.nextSessionTs();
  }

  markRunningIfInactive(sid: string): boolean {
    const entry = this.activeSessions.get(sid);
    if (!entry || isActiveSessionStatus(entry.status)) return false;
    entry.status = 'running';
    entry.updatedAt = this.nextSessionTs();
    return true;
  }

  closeSession(sid: string): void {
    this.closedSessions.add(sid);
    this.clearPendingForSession(sid);
    this.activeSessions.delete(sid);
  }

  updateWorktree(sid: string, worktree: WorktreeInfo | null): void {
    const entry = this.activeSessions.get(sid);
    if (!entry) return;
    entry.worktree = worktree;
    entry.updatedAt = this.nextSessionTs();
  }

  markWorktreeConflict(sid: string): void {
    const entry = this.activeSessions.get(sid);
    if (!entry?.worktree) return;
    entry.worktree = { ...entry.worktree, status: 'conflict' };
    entry.updatedAt = this.nextSessionTs();
  }

  syncSessionAfterPendingResolved(sid: string): void {
    const entry = this.activeSessions.get(sid);
    if (!entry) return;
    const remaining = this.countPendingForSession(sid);
    entry.pendingCount = remaining;
    entry.updatedAt = this.nextSessionTs();
    if (remaining === 0 && isPendingSessionStatus(entry.status)) {
      entry.status = 'running';
    }
  }

  resolvePendingApproval(approvalId: string, sid: string): void {
    this.pendingApprovals.delete(approvalId);
    this.syncSessionAfterPendingResolved(sid);
  }

  resolvePendingPlan(planId: string, sid: string): void {
    this.pendingPlans.delete(planId);
    this.syncSessionAfterPendingResolved(sid);
  }

  resolvePendingPatch(patchId: string, sid: string): void {
    this.pendingPatches.delete(patchId);
    this.syncSessionAfterPendingResolved(sid);
  }

  listActiveSessions(): ActiveSessionSummary[] {
    return [...this.activeSessions.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((s) => ({
        ...s,
        worktree: s.worktree ? { ...s.worktree } : null,
      }));
  }

  beginReplay(sid: string): Set<string> {
    const seenPending = new Set<string>();
    this.replayingSessionId = sid;
    this.replayedPendingKeys = seenPending;
    return seenPending;
  }

  endReplay(sid: string, seenPending: Set<string>): void {
    if (this.replayingSessionId === sid) this.replayingSessionId = '';
    if (this.replayedPendingKeys === seenPending) this.replayedPendingKeys = null;
  }

  applyResumedSession(
    entry: ActiveSessionSummary,
    resumed: SessionResumeResult,
    seenPending: Set<string>,
    hasEndedHistory: boolean,
  ): ResumedSessionEffect {
    const target = entry.sessionId;
    const pendingEvents: Array<{ method: string; params: unknown }> = [];
    this.clearPendingForSession(target);

    if (resumed.pendingApproval) {
      const approvalPayload: EventApprovalRequest = {
        sessionId: target,
        ...resumed.pendingApproval,
      };
      this.pendingApprovals.set(approvalPayload.approvalId, { sessionId: target });
      if (!seenPending.has(`approval:${approvalPayload.approvalId}`)) {
        pendingEvents.push({ method: EVENTS.ApprovalRequest, params: approvalPayload });
      }
    }
    if (resumed.pendingPatch) {
      const patchPayload: EventFilePatchPending = {
        sessionId: target,
        ...resumed.pendingPatch,
      };
      this.pendingPatches.set(patchPayload.patchId, patchPayload);
      if (!seenPending.has(`patch:${patchPayload.patchId}`)) {
        pendingEvents.push({ method: EVENTS.FilePatchPending, params: patchPayload });
      }
    }
    if (resumed.pendingPlan) {
      const planPayload: EventPlanRequest = {
        sessionId: target,
        ...resumed.pendingPlan,
      };
      this.pendingPlans.set(planPayload.planId, { sessionId: target });
      if (!seenPending.has(`plan:${planPayload.planId}`)) {
        pendingEvents.push({ method: EVENTS.PlanRequest, params: planPayload });
      }
    }

    let worktreeChanged = false;
    let worktree: WorktreeInfo | null = null;
    if (resumed.worktree !== undefined) {
      entry.worktree = resumed.worktree ? { ...resumed.worktree } : null;
      worktreeChanged = true;
      worktree = entry.worktree ? { ...entry.worktree } : null;
    }

    if (resumed.state && resumed.state !== 'idle') {
      entry.status = resumed.state;
    } else if (resumed.state === 'idle' && isActiveSessionStatus(entry.status)) {
      entry.status = hasEndedHistory ? 'completed' : 'idle';
    }
    entry.pendingCount = this.countPendingForSession(target);
    entry.updatedAt = this.nextSessionTs();

    return { pendingEvents, worktreeChanged, worktree };
  }

  getFallbackPendingPatches(sid: string, seenPending: Set<string>): EventFilePatchPending[] {
    const patches: EventFilePatchPending[] = [];
    for (const patch of this.pendingPatches.values()) {
      if (patch.sessionId === sid && !seenPending.has(`patch:${patch.patchId}`)) {
        patches.push(patch);
      }
    }
    return patches;
  }

  applyDaemonNotification(
    n: JsonRpcNotification,
    currentSessionId: string,
  ): DaemonNotificationOutcome {
    const { method, params } = n;
    const p =
      params && typeof params === 'object' ? (params as Record<string, unknown>) : undefined;
    const eventSid = typeof p?.sessionId === 'string' ? p.sessionId : '';
    const isReplaying = Boolean(
      eventSid && this.replayingSessionId && eventSid === this.replayingSessionId,
    );
    const isClosed = Boolean(eventSid && this.closedSessions.has(eventSid));
    const isBackground = Boolean(eventSid && currentSessionId && eventSid !== currentSessionId);
    let shouldEmitSessions = false;

    if (!isReplaying) {
      if (method === EVENTS.FilePatchPending) {
        const patch = params as EventFilePatchPending;
        if (patch?.patchId) {
          this.pendingPatches.set(patch.patchId, patch);
        }
      } else if (method === EVENTS.FilePatchResult) {
        const res = params as EventFilePatchResult;
        if (res?.patchId) {
          this.pendingPatches.delete(res.patchId);
        }
      } else if (method === EVENTS.ApprovalRequest) {
        const approval = params as EventApprovalRequest;
        if (approval?.approvalId) {
          this.pendingApprovals.set(approval.approvalId, {
            sessionId: approval.sessionId || eventSid,
          });
        }
      } else if (method === 'approval.responded' || method === 'approval.expired') {
        const approvalId = typeof p?.approvalId === 'string' ? p.approvalId : '';
        if (approvalId) this.pendingApprovals.delete(approvalId);
      } else if (method === EVENTS.PlanRequest) {
        const plan = params as EventPlanRequest;
        if (plan?.planId) {
          this.pendingPlans.set(plan.planId, {
            sessionId: plan.sessionId || eventSid,
          });
        }
      } else if (method === 'plan.responded' || method === 'plan.expired') {
        const planId = typeof p?.planId === 'string' ? p.planId : '';
        if (planId) this.pendingPlans.delete(planId);
      } else if (method === EVENTS.SessionEnded && eventSid) {
        this.clearPendingForSession(eventSid);
      }
    } else if (eventSid === currentSessionId && this.replayedPendingKeys) {
      if (method === EVENTS.FilePatchPending && typeof p?.patchId === 'string') {
        this.replayedPendingKeys.add(`patch:${p.patchId}`);
      } else if (method === EVENTS.ApprovalRequest && typeof p?.approvalId === 'string') {
        this.replayedPendingKeys.add(`approval:${p.approvalId}`);
      } else if (method === EVENTS.PlanRequest && typeof p?.planId === 'string') {
        this.replayedPendingKeys.add(`plan:${p.planId}`);
      }
    }

    if (eventSid && !isClosed && !isReplaying) {
      const existing = this.activeSessions.get(eventSid);
      const prevStatus = existing?.status;
      const prevTitle = existing?.title;
      const prevPending = existing?.pendingCount;
      const entry = this.ensureActiveSession(eventSid);
      entry.updatedAt = this.nextSessionTs();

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
      entry.pendingCount = this.countPendingForSession(eventSid);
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

    return { eventSid, isReplaying, isClosed, isBackground, shouldEmitSessions };
  }
}

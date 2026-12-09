/**
 * 独立 Web 三栏工程工作台右栏与壳层控制器（Spec 005）。
 *
 * 职责：
 *  - 主题切换（暗色默认 / 浅色 `body.wb-light` + `localStorage` 持久化）与左右栏折叠、右栏拖拽调宽；
 *  - 工作区标识同步（`applyWorkbenchInit`）、工作区浮层与活跃并发会话列表（Spec 008）；
 *  - 任务进度清单条（`#wb-todo-bar`）与子代理轻量状态提示；
 *  - 装配 Tab 1/2（`workbenchFileTree.js`）与 Tab 3/4（`workbenchOpsPanel.js`）控制器并统一分发事件（`handleWorkbenchEvent`）。
 *
 * 零外部依赖，纯 ESM + JSDoc，满足 `tsconfig.web.json` 的 `checkJs` 检查。
 */
import { basenameOf, createFileAndGitController } from './workbenchFileTree.js';
import { createOpsPanelController } from './workbenchOpsPanel.js';

export { formatCacheHitRate } from './workbenchOpsPanel.js';

const THEME_STORAGE_KEY = 'codehelm.web.theme';
const RIGHT_SIDEBAR_MIN_WIDTH = 280;
const RIGHT_SIDEBAR_MAX_WIDTH = 720;
const RIGHT_SIDEBAR_DEFAULT_WIDTH = 420;
const VALID_TABS = new Set(['files', 'changes', 'trace', 'ops']);
const VALID_TODO_STATUSES = new Set(['pending', 'in_progress', 'completed', 'cancelled']);
const VALID_SESSION_STATUSES = new Set([
  'idle',
  'running',
  'pending_approval',
  'pending_patch',
  'pending_plan',
  'completed',
  'error',
  'canceled',
]);

/**
 * @typedef {'pending' | 'in_progress' | 'completed' | 'cancelled'} TodoStatus
 *
 * @typedef {{
 *   id?: string;
 *   content?: string;
 *   status?: TodoStatus | string;
 * }} TodoItemPayload
 *
 * @typedef {'idle' | 'running' | 'pending_approval' | 'pending_patch' | 'pending_plan' | 'completed' | 'error' | 'canceled'} ActiveSessionStatus
 *
 * @typedef {{
 *   sessionId?: string;
 *   title?: string;
 *   status?: ActiveSessionStatus | string;
 *   worktree?: { branch?: string; path?: string } | null;
 *   pendingCount?: number;
 *   updatedAt?: number;
 * }} ActiveSessionItem
 *
 * @typedef {{
 *   currentSessionId?: string;
 *   sessions?: ActiveSessionItem[];
 * }} ActiveSessionsPayload
 *
 * @typedef {{
 *   vscode?: { postMessage: (msg: any) => void };
 *   transport?: { postMessage: (msg: any) => void };
 *   dom?: Record<string, any>;
 *   state?: Record<string, any>;
 *   api?: Record<string, any>;
 * }} WorkbenchPanelContext
 */

/**
 * 归一化并发活跃会话状态。
 *
 * @param {string | undefined} raw
 * @returns {ActiveSessionStatus}
 */
function normalizeSessionStatus(raw) {
  return raw && VALID_SESSION_STATUSES.has(raw) ? /** @type {ActiveSessionStatus} */ (raw) : 'idle';
}

/**
 * 返回并发活跃会话状态的中文语义标签（用于 tooltip 与无障碍提示）。
 *
 * @param {ActiveSessionStatus} status
 * @returns {string}
 */
function sessionStatusLabel(status) {
  switch (status) {
    case 'running':
      return '运行中';
    case 'pending_approval':
      return '待审批';
    case 'pending_patch':
      return '待确认补丁';
    case 'pending_plan':
      return '待确认计划';
    case 'completed':
      return '已完成';
    case 'error':
      return '执行出错';
    case 'canceled':
      return '已取消';
    default:
      return '空闲';
  }
}

/**
 * 归一化任务状态。
 *
 * @param {string | undefined} raw
 * @returns {TodoStatus}
 */
function normalizeTodoStatus(raw) {
  return raw && VALID_TODO_STATUSES.has(raw) ? /** @type {TodoStatus} */ (raw) : 'pending';
}

/**
 * 返回任务状态的简洁中文标注与标记字符。
 *
 * @param {TodoStatus} status
 * @returns {{ marker: string, label: string }}
 */
function todoStatusMeta(status) {
  switch (status) {
    case 'completed':
      return { marker: '✓', label: '已完成' };
    case 'in_progress':
      return { marker: '●', label: '进行中' };
    case 'cancelled':
      return { marker: '×', label: '已取消' };
    default:
      return { marker: '○', label: '待办' };
  }
}

/**
 * 切换 `#wb-todo-bar` 展开/收起状态。
 *
 * @param {boolean} expanded
 */
function setTodoBarExpanded(expanded) {
  const bar = document.getElementById('wb-todo-bar');
  const listEl = document.getElementById('wb-todo-list');
  const toggleBtn = document.getElementById('wb-todo-toggle');
  if (bar) bar.classList.toggle('expanded', expanded);
  if (listEl) listEl.hidden = !expanded;
  if (toggleBtn) {
    toggleBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    toggleBtn.textContent = expanded ? '收起' : '展开';
  }
}

/**
 * 渲染位于 `#composer-box` 上方的紧凑任务进度清单条（`#wb-todo-bar`）。
 * 若 `todos` 为空，则自动隐藏并复位折叠态。
 *
 * @param {TodoItemPayload[] | null | undefined} todos
 */
export function renderTodoBar(todos) {
  const bar = document.getElementById('wb-todo-bar');
  if (!bar) return;

  const progressEl = document.getElementById('wb-todo-progress');
  const currentEl = document.getElementById('wb-todo-current');
  const listEl = document.getElementById('wb-todo-list');

  const items = Array.isArray(todos)
    ? todos
        .filter((item) => item && typeof item === 'object')
        .map((item, idx) => ({
          id: typeof item.id === 'string' && item.id ? item.id : `todo-${idx + 1}`,
          content: typeof item.content === 'string' ? item.content.trim() : '',
          status: normalizeTodoStatus(item.status),
        }))
        .filter((item) => item.content.length > 0)
    : [];

  if (items.length === 0) {
    bar.hidden = true;
    setTodoBarExpanded(false);
    if (progressEl) progressEl.textContent = '任务进度 0/0';
    if (currentEl) {
      currentEl.textContent = '';
      currentEl.title = '';
    }
    if (listEl) listEl.textContent = '';
    return;
  }

  const completedCount = items.filter((item) => item.status === 'completed').length;
  const activeItem = items.find((item) => item.status === 'in_progress');
  const pendingItem = items.find((item) => item.status === 'pending');

  if (progressEl) {
    progressEl.textContent = `任务进度 ${completedCount}/${items.length}`;
  }
  if (currentEl) {
    const headline = activeItem
      ? activeItem.content
      : completedCount === items.length
        ? '全部完成'
        : pendingItem
          ? pendingItem.content
          : '';
    currentEl.textContent = headline;
    currentEl.title = headline;
  }

  if (listEl) {
    listEl.textContent = '';
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'wb-todo-item';
      row.setAttribute('role', 'listitem');
      row.dataset.status = item.status;
      row.dataset.todoId = item.id;

      const meta = todoStatusMeta(item.status);
      const markerEl = document.createElement('span');
      markerEl.className = 'wb-todo-marker';
      markerEl.setAttribute('aria-hidden', 'true');
      markerEl.textContent = meta.marker;

      const textEl = document.createElement('span');
      textEl.className = 'wb-todo-text';
      textEl.textContent = item.content;
      textEl.title = item.content;

      const statusEl = document.createElement('span');
      statusEl.className = 'wb-todo-status';
      statusEl.textContent = meta.label;

      row.appendChild(markerEl);
      row.appendChild(textEl);
      row.appendChild(statusEl);
      listEl.appendChild(row);
    }
  }

  bar.hidden = false;
}

/**
 * 创建独立 Web 工作台右栏与壳层控制器。
 *
 * @param {WorkbenchPanelContext} [ctx]
 */
export function createWorkbenchPanels(ctx) {
  const safeCtx = ctx || {};

  /** @type {Map<string, { task: string; focusPath?: string }>} */
  const activeSubagents = new Map();

  let activeTab = 'files';

  /** @param {Record<string, any>} msg */
  function post(msg) {
    const sender = safeCtx.vscode || safeCtx.transport;
    if (sender && typeof sender.postMessage === 'function') {
      sender.postMessage(msg);
    }
  }

  /**
   * @param {string} id
   * @returns {HTMLElement | null}
   */
  function byId(id) {
    return document.getElementById(id);
  }

  // -------------------------------------------------------------------------
  // 主题切换（暗色默认 / 浅色 body.wb-light）
  // -------------------------------------------------------------------------

  /** @returns {'dark' | 'light'} */
  function readStoredTheme() {
    try {
      const stored =
        typeof localStorage !== 'undefined' ? localStorage.getItem(THEME_STORAGE_KEY) : null;
      return stored === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  }

  /** @param {'dark' | 'light'} theme */
  function applyTheme(theme) {
    const isLight = theme === 'light';
    if (document.body) {
      document.body.classList.toggle('wb-light', isLight);
    }
    const btn = byId('btn-theme-toggle');
    if (btn) {
      btn.setAttribute('aria-pressed', isLight ? 'true' : 'false');
      btn.dataset.theme = isLight ? 'light' : 'dark';
      btn.title = isLight ? '切换到暗色主题' : '切换到浅色主题';
    }
  }

  /** @returns {'dark' | 'light'} */
  function toggleTheme() {
    const isCurrentlyLight = Boolean(document.body && document.body.classList.contains('wb-light'));
    /** @type {'dark' | 'light'} */
    const next = isCurrentlyLight ? 'dark' : 'light';
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(THEME_STORAGE_KEY, next);
      }
    } catch {
      // 隐私模式或受限环境可能禁用 localStorage，忽略即可
    }
    applyTheme(next);
    return next;
  }

  // -------------------------------------------------------------------------
  // 左右栏折叠 & 右栏拖拽调宽 & Tab 切换
  // -------------------------------------------------------------------------

  /** @param {boolean} collapsed */
  function setLeftCollapsed(collapsed) {
    const left = byId('wb-sidebar-left');
    if (!left) return;
    left.classList.toggle('collapsed', collapsed);
    const btn = byId('btn-toggle-left');
    if (btn) btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  }

  /** @param {boolean} collapsed */
  function setRightCollapsed(collapsed) {
    const right = byId('wb-sidebar-right');
    if (!right) return;
    right.classList.toggle('collapsed', collapsed);
    const btn = byId('btn-toggle-right');
    if (btn) btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  }

  /**
   * 切换右栏 4 个面板：`files` / `changes` / `trace` / `ops`。
   *
   * @param {string} tabName
   */
  function activateTab(tabName) {
    if (!VALID_TABS.has(tabName)) return;
    activeTab = tabName;

    const buttons = document.querySelectorAll('.wb-tab-btn[data-tab]');
    for (const node of buttons) {
      const btn = /** @type {HTMLElement} */ (node);
      const isActive = btn.dataset.tab === tabName;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
    }

    /** @type {Array<[string, string]>} */
    const paneMap = [
      ['files', 'wb-pane-files'],
      ['changes', 'wb-pane-changes'],
      ['trace', 'wb-pane-trace'],
      ['ops', 'wb-pane-ops'],
    ];
    for (const [key, paneId] of paneMap) {
      const pane = byId(paneId);
      if (!pane) continue;
      const isActive = key === tabName;
      pane.hidden = !isActive;
      pane.classList.toggle('active', isActive);
    }

    if (tabName === 'trace') {
      opsPanel.renderCostCards();
    } else if (tabName === 'ops') {
      post({ kind: 'web.services.status' });
    }
  }

  function installRightResizer() {
    const resizer = byId('wb-resizer-right');
    const rightSidebar = byId('wb-sidebar-right');
    if (!resizer || !rightSidebar) return;

    /** @param {MouseEvent} e */
    resizer.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const startX = e.clientX;
      const rectWidth =
        typeof rightSidebar.getBoundingClientRect === 'function'
          ? rightSidebar.getBoundingClientRect().width
          : 0;
      const inlineWidth = parseInt(rightSidebar.style.width || '', 10);
      const startWidth =
        rectWidth > 0
          ? rectWidth
          : Number.isFinite(inlineWidth) && inlineWidth > 0
            ? inlineWidth
            : RIGHT_SIDEBAR_DEFAULT_WIDTH;

      resizer.classList.add('dragging');
      if (document.body) document.body.classList.add('wb-resizing');

      /** @param {MouseEvent} moveEvent */
      const onMouseMove = (moveEvent) => {
        const delta = startX - moveEvent.clientX;
        const clamped = Math.max(
          RIGHT_SIDEBAR_MIN_WIDTH,
          Math.min(RIGHT_SIDEBAR_MAX_WIDTH, Math.round(startWidth + delta)),
        );
        rightSidebar.style.width = `${clamped}px`;
      };

      const onMouseUp = () => {
        resizer.classList.remove('dragging');
        if (document.body) document.body.classList.remove('wb-resizing');
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp);
      };

      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', onMouseUp);
    });
  }

  // -------------------------------------------------------------------------
  // 子模块控制器装配（文件树/Git + 成本/终端/服务）
  // -------------------------------------------------------------------------

  const fileAndGit = createFileAndGitController({
    byId,
    post,
    ctx: safeCtx,
    setRightCollapsed,
    activateTab,
  });

  const opsPanel = createOpsPanelController({
    byId,
    post,
    ctx: safeCtx,
    setRightCollapsed,
    activateTab,
  });

  // -------------------------------------------------------------------------
  // 工作区标识、浮层与活跃并发会话列表
  // -------------------------------------------------------------------------

  /** @type {string} */
  let currentWorkspaceRoot = '';
  /** @type {Array<{ path: string, name?: string, lastUsedAt?: number }>} */
  let recentWorkspaces = [];

  function renderRecentWorkspaces() {
    const wrap = byId('wb-workspace-recent-wrap');
    const list = byId('wb-workspace-recent');
    if (!list) return;
    list.textContent = '';
    if (!recentWorkspaces.length) {
      if (wrap) wrap.hidden = true;
      return;
    }
    if (wrap) wrap.hidden = false;
    const frag = document.createDocumentFragment();
    for (const item of recentWorkspaces) {
      if (!item || typeof item.path !== 'string' || !item.path) continue;
      const isCurrent = item.path === currentWorkspaceRoot;
      const row = document.createElement('button');
      row.type = 'button';
      row.className = `workspace-recent-item${isCurrent ? ' active' : ''}`;
      row.dataset.path = item.path;
      row.title = item.path;

      const nameEl = document.createElement('span');
      nameEl.className = 'workspace-recent-name';
      nameEl.textContent = item.name || basenameOf(item.path) || item.path;

      const pathEl = document.createElement('span');
      pathEl.className = 'workspace-recent-path mono';
      pathEl.textContent = item.path;

      row.append(nameEl, pathEl);
      row.addEventListener('click', () => {
        post({ kind: 'web.workspace.select', path: item.path });
        setWorkspacePopoverOpen(false);
      });
      frag.appendChild(row);
    }
    list.appendChild(frag);
  }

  /** @param {boolean} open */
  function setWorkspacePopoverOpen(open) {
    const pop = byId('workspace-popover');
    const btn = byId('btn-add-workspace');
    if (!pop) return;
    pop.hidden = !open;
    if (btn) btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) {
      renderRecentWorkspaces();
      const inp = /** @type {HTMLInputElement | null} */ (byId('wb-workspace-input'));
      if (inp) {
        if (!inp.value && currentWorkspaceRoot) inp.value = currentWorkspaceRoot;
        inp.focus();
        inp.select();
      }
    }
  }

  /**
   * 应用工作区切换（同时刷新左上角标识、最近列表、文件树与 Git 视图）。
   *
   * @param {Record<string, any> | null | undefined} info
   */
  function applyWorkspaceState(info) {
    const data = info && typeof info === 'object' ? info : {};
    const workspaceRoot = typeof data.workspaceRoot === 'string' ? data.workspaceRoot : '';
    const workspaceName =
      typeof data.workspaceName === 'string' && data.workspaceName.trim()
        ? data.workspaceName.trim()
        : basenameOf(workspaceRoot) || '工作区';

    currentWorkspaceRoot = workspaceRoot;
    if (Array.isArray(data.workspaces)) {
      recentWorkspaces = data.workspaces;
    }

    const nameEl = byId('wb-workspace-name');
    if (nameEl) {
      nameEl.textContent = workspaceName;
      nameEl.title = workspaceName;
    }
    const pathEl = byId('wb-workspace-path');
    if (pathEl) {
      pathEl.textContent = workspaceRoot;
      pathEl.title = workspaceRoot;
    }
    const btnWorkspace = byId('btn-add-workspace');
    if (btnWorkspace && workspaceRoot) {
      btnWorkspace.title = `当前工作区：${workspaceRoot}（点击添加或切换）`;
    }
    renderRecentWorkspaces();
  }

  /**
   * 渲染左栏「活跃会话」并发列表（`#wb-active-sessions`）。
   *
   * @param {ActiveSessionsPayload | null | undefined} payload
   */
  function renderActiveSessions(payload) {
    const data = payload && typeof payload === 'object' ? payload : {};
    const currentSessionId =
      typeof data.currentSessionId === 'string' ? data.currentSessionId.trim() : '';
    const sessions = Array.isArray(data.sessions)
      ? data.sessions.filter((item) => item && typeof item.sessionId === 'string' && item.sessionId)
      : [];

    const countEl = byId('wb-active-sessions-count');
    if (countEl) {
      countEl.textContent = String(sessions.length);
    }

    const listEl = byId('wb-active-sessions');
    if (!listEl) return;
    listEl.textContent = '';

    if (sessions.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'wb-session-empty muted';
      empty.textContent = '暂无活跃会话';
      listEl.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const session of sessions) {
      const sid = String(session.sessionId || '');
      if (!sid) continue;

      const isCurrent = Boolean(currentSessionId && sid === currentSessionId);
      const status = normalizeSessionStatus(session.status);
      const statusText = sessionStatusLabel(status);
      const rawTitle = typeof session.title === 'string' ? session.title.trim() : '';
      const titleText = rawTitle || '新会话';
      const pendingCount =
        typeof session.pendingCount === 'number' &&
        Number.isFinite(session.pendingCount) &&
        session.pendingCount > 0
          ? Math.floor(session.pendingCount)
          : 0;

      const row = document.createElement('div');
      row.className = `wb-session-item${isCurrent ? ' active' : ''}`;
      row.setAttribute('role', 'listitem');
      row.tabIndex = 0;
      row.dataset.sessionId = sid;
      row.dataset.status = status;
      if (isCurrent) {
        row.setAttribute('aria-current', 'true');
      }

      const dot = document.createElement('span');
      dot.className = 'wb-session-dot';
      dot.dataset.status = status;
      dot.title = statusText;
      dot.setAttribute('aria-label', statusText);

      const titleEl = document.createElement('span');
      titleEl.className = 'wb-session-title';
      titleEl.textContent = titleText;
      titleEl.title = titleText;

      row.append(dot, titleEl);

      if (session.worktree) {
        const wtBadge = document.createElement('span');
        wtBadge.className = 'wb-session-wt';
        wtBadge.textContent = 'WT';
        const branch =
          typeof session.worktree === 'object' && typeof session.worktree.branch === 'string'
            ? session.worktree.branch.trim()
            : '';
        wtBadge.title = branch ? `Git Worktree: ${branch}` : 'Git Worktree 隔离工作树';
        row.appendChild(wtBadge);
      }

      if (pendingCount > 0) {
        const pendingBadge = document.createElement('span');
        pendingBadge.className = 'wb-session-pending';
        pendingBadge.textContent = String(pendingCount);
        pendingBadge.title = '待审批或补丁确认';
        row.appendChild(pendingBadge);
      }

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'wb-session-close';
      closeBtn.textContent = '×';
      closeBtn.title = '关闭会话';
      closeBtn.setAttribute('aria-label', `关闭会话 ${titleText}`);
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        post({ kind: 'web.sessions.close', sessionId: sid });
      });
      row.appendChild(closeBtn);

      row.addEventListener('click', () => {
        if (!isCurrent) {
          post({ kind: 'web.sessions.switch', sessionId: sid });
        }
      });
      row.addEventListener('keydown', (e) => {
        if (e.target !== row) return;
        if ((e.key === 'Enter' || e.key === ' ') && !isCurrent) {
          e.preventDefault();
          post({ kind: 'web.sessions.switch', sessionId: sid });
        }
      });

      frag.appendChild(row);
    }
    listEl.appendChild(frag);
  }

  /**
   * 消费 `init` 快照中的工作区标识，并自动触发首次文件树与 Git 状态拉取。
   *
   * @param {Record<string, any> | null | undefined} initState
   */
  function applyWorkbenchInit(initState) {
    applyWorkspaceState(initState);
    if (initState && Array.isArray(initState.sessions)) {
      renderActiveSessions({
        currentSessionId: typeof initState.sessionId === 'string' ? initState.sessionId : '',
        sessions: initState.sessions,
      });
    }
    post({ kind: 'web.fs.list', dir: '' });
    post({ kind: 'web.git.status' });
    opsPanel.renderCostCards();
  }

  /**
   * 同步子代理运行中的轻量状态徽标。
   */
  function renderSubagentStatus() {
    const badge = byId('wb-todo-subagent');
    if (!badge) return;
    if (activeSubagents.size === 0) {
      badge.hidden = true;
      badge.textContent = '';
      badge.title = '';
      return;
    }
    const entries = Array.from(activeSubagents.values());
    const latest = entries[entries.length - 1];
    const taskText = latest && latest.task ? latest.task.trim() : '调研中';
    const shortTask = taskText.length > 20 ? `${taskText.slice(0, 20)}…` : taskText;
    const countSuffix = activeSubagents.size > 1 ? ` (${activeSubagents.size})` : '';
    badge.textContent = `子代理: ${shortTask}${countSuffix}`;
    badge.title = latest && latest.focusPath ? `${taskText} (${latest.focusPath})` : taskText;
    badge.hidden = false;
  }

  // -------------------------------------------------------------------------
  // 事件路由（web.* / harness 运行时事件）
  // -------------------------------------------------------------------------

  /**
   * 处理 Web 工作台专属后端推送事件。
   *
   * @param {string} method
   * @param {any} params
   * @returns {boolean} 是否已处理
   */
  function handleWorkbenchEvent(method, params) {
    switch (method) {
      case 'todo.updated':
        renderTodoBar(params && Array.isArray(params.todos) ? params.todos : []);
        return true;
      case 'subagent.started': {
        const id =
          params && typeof params.subagentId === 'string' && params.subagentId
            ? params.subagentId
            : `subagent-${activeSubagents.size + 1}`;
        const task = params && typeof params.task === 'string' ? params.task : '';
        const focusPath =
          params && typeof params.focusPath === 'string' ? params.focusPath : undefined;
        activeSubagents.set(id, { task, focusPath });
        renderSubagentStatus();
        return true;
      }
      case 'subagent.ended': {
        const id = params && typeof params.subagentId === 'string' ? params.subagentId : '';
        if (id) {
          activeSubagents.delete(id);
        } else {
          activeSubagents.clear();
        }
        renderSubagentStatus();
        return true;
      }
      case 'web.fs.listed':
        fileAndGit.renderFileList(params);
        return true;
      case 'web.fs.content':
        fileAndGit.renderFilePreview(params);
        return true;
      case 'web.git.status':
        fileAndGit.renderGitStatus(params);
        return true;
      case 'web.git.diff':
        fileAndGit.renderGitDiff(params);
        return true;
      case 'web.trajectory.summary':
        opsPanel.renderCostCards(params && params.summary ? params.summary : params);
        return true;
      case 'web.workspace.picked': {
        const picked = params && typeof params.path === 'string' ? params.path.trim() : '';
        if (picked) {
          const inp = /** @type {HTMLInputElement | null} */ (byId('wb-workspace-input'));
          if (inp) inp.value = picked;
          post({ kind: 'web.workspace.select', path: picked });
        }
        return true;
      }
      case 'web.workspace.changed':
        fileAndGit.resetWorkspaceState();
        applyWorkspaceState(params);
        setWorkspacePopoverOpen(false);
        return true;
      case 'web.services.status':
        opsPanel.renderServicesStatus(params);
        return true;
      case 'web.sessions.updated':
        renderActiveSessions(params);
        return true;
      case 'web.verify.result':
        opsPanel.renderVerifyResult(params);
        return true;
      case 'web.trace.exported':
        opsPanel.triggerTraceDownload(params);
        return true;
      case 'tool.started':
      case 'tool.output.delta':
      case 'tool.executed':
        return opsPanel.handleToolEvent(method, params);
      default:
        return false;
    }
  }

  // -------------------------------------------------------------------------
  // 一次性 DOM 事件绑定与初始状态
  // -------------------------------------------------------------------------

  applyTheme(readStoredTheme());

  const btnThemeToggle = byId('btn-theme-toggle');
  if (btnThemeToggle) {
    btnThemeToggle.addEventListener('click', () => {
      toggleTheme();
    });
  }

  const btnToggleLeft = byId('btn-toggle-left');
  if (btnToggleLeft) {
    btnToggleLeft.addEventListener('click', () => {
      const left = byId('wb-sidebar-left');
      if (!left) return;
      setLeftCollapsed(!left.classList.contains('collapsed'));
    });
  }

  const btnToggleRight = byId('btn-toggle-right');
  if (btnToggleRight) {
    btnToggleRight.addEventListener('click', () => {
      const right = byId('wb-sidebar-right');
      if (!right) return;
      setRightCollapsed(!right.classList.contains('collapsed'));
    });
  }

  installRightResizer();

  for (const node of document.querySelectorAll('.wb-tab-btn[data-tab]')) {
    const btn = /** @type {HTMLElement} */ (node);
    btn.addEventListener('click', () => {
      if (btn.dataset.tab) activateTab(btn.dataset.tab);
    });
  }

  const btnAddWorkspace = byId('btn-add-workspace');
  const workspacePopover = byId('workspace-popover');
  const workspaceInput = /** @type {HTMLInputElement | null} */ (byId('wb-workspace-input'));
  const btnWorkspaceBrowse = byId('wb-btn-workspace-browse');
  const btnWorkspaceConfirm = byId('wb-btn-workspace-confirm');

  if (btnAddWorkspace && workspacePopover) {
    btnAddWorkspace.addEventListener('click', (e) => {
      e.stopPropagation();
      setWorkspacePopoverOpen(workspacePopover.hidden);
    });
    document.addEventListener('click', (e) => {
      if (workspacePopover.hidden) return;
      const target = /** @type {Node | null} */ (e.target);
      if (target && !workspacePopover.contains(target) && !btnAddWorkspace.contains(target)) {
        setWorkspacePopoverOpen(false);
      }
    });
  }

  if (btnWorkspaceBrowse) {
    btnWorkspaceBrowse.addEventListener('click', () => {
      post({ kind: 'web.workspace.pick' });
    });
  }

  const submitWorkspaceInput = () => {
    if (!workspaceInput) return;
    const val = workspaceInput.value.trim();
    if (!val) return;
    post({ kind: 'web.workspace.select', path: val });
  };

  if (btnWorkspaceConfirm) {
    btnWorkspaceConfirm.addEventListener('click', submitWorkspaceInput);
  }
  if (workspaceInput) {
    workspaceInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitWorkspaceInput();
      } else if (e.key === 'Escape') {
        setWorkspacePopoverOpen(false);
      }
    });
  }

  const todoToggleBtn = byId('wb-todo-toggle');
  const todoListEl = byId('wb-todo-list');
  if (todoToggleBtn && todoListEl) {
    todoToggleBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setTodoBarExpanded(todoListEl.hidden);
    });
  }
  const todoBarEl = byId('wb-todo-bar');
  const todoHeadEl = todoBarEl ? todoBarEl.querySelector('.wb-todo-head') : null;
  if (todoHeadEl && todoListEl) {
    todoHeadEl.addEventListener('click', (e) => {
      const target = /** @type {HTMLElement | null} */ (e.target);
      if (target && todoToggleBtn && todoToggleBtn.contains(target)) return;
      setTodoBarExpanded(todoListEl.hidden);
    });
  }

  const btnNewConcurrent = byId('wb-btn-new-concurrent');
  if (btnNewConcurrent) {
    btnNewConcurrent.addEventListener('click', () => {
      post({
        kind: 'web.sessions.create',
        worktree: Boolean(safeCtx.state && safeCtx.state.worktreeModeEnabled),
      });
    });
  }

  return {
    applyTheme,
    toggleTheme,
    setLeftCollapsed,
    setRightCollapsed,
    activateTab,
    getActiveTab: () => activeTab,
    applyWorkbenchInit,
    renderActiveSessions,
    renderFileList: fileAndGit.renderFileList,
    renderFilePreview: fileAndGit.renderFilePreview,
    mentionCurrentFile: fileAndGit.mentionCurrentFile,
    renderGitStatus: fileAndGit.renderGitStatus,
    renderGitDiff: fileAndGit.renderGitDiff,
    openInlinePatchDiff: fileAndGit.openInlinePatchDiff,
    renderCostCards: opsPanel.renderCostCards,
    renderTodoBar,
    appendTerminalChunk: opsPanel.appendTerminalChunk,
    clearTerminal: opsPanel.clearTerminal,
    renderVerifyResult: opsPanel.renderVerifyResult,
    renderServicesStatus: opsPanel.renderServicesStatus,
    triggerTraceDownload: opsPanel.triggerTraceDownload,
    handleWorkbenchEvent,
  };
}

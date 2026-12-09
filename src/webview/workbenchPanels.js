/**
 * 独立 Web 三栏工程工作台右栏与壳层控制器（Spec 005）。
 *
 * 职责：
 *  - 主题切换（暗色默认 / 浅色 `body.wb-light` + `localStorage` 持久化）与左右栏折叠、右栏拖拽调宽；
 *  - 工作区标识同步（`applyWorkbenchInit`）与建连后自动拉取根目录文件列表 & Git 状态；
 *  - Tab 1（文件浏览器）：根目录渲染、子目录懒加载展开/折叠、代码与图片预览、一键 `@` 引用写入 `stagedMentions`；
 *  - Tab 2（变更 & Diff）：Git 分支徽标、变更文件列表、高亮行级/unified Diff、Agent 补丁内联审阅（不遮挡中栏对话流）；
 *  - Tab 3（成本 & 迹线看板）：4 张紧凑指标卡（总 Token、缓存命中率、模型调用次数、工具成功率与平均耗时）；
 *  - 事件分发：`handleWorkbenchEvent(method, params)`。
 *
 * 零外部依赖，纯 ESM + JSDoc，满足 `tsconfig.web.json` 的 `checkJs` 检查。
 */
import { computeLineDiff } from './webDiff.js';
import { summarizeTrajectory, formatTokens } from '../usageSummary.ts';

const THEME_STORAGE_KEY = 'codehelm.web.theme';
const RIGHT_SIDEBAR_MIN_WIDTH = 280;
const RIGHT_SIDEBAR_MAX_WIDTH = 720;
const RIGHT_SIDEBAR_DEFAULT_WIDTH = 420;
const VALID_TABS = new Set(['files', 'changes', 'trace', 'ops']);
const TERMINAL_TOOL_NAMES = new Set(['bash_execute', 'verify_checks']);
const MAX_TERMINAL_ENTRIES = 60;

/**
 * @typedef {{
 *   name: string;
 *   path: string;
 *   kind: 'dir' | 'file';
 *   size?: number;
 * }} FileTreeEntry
 *
 * @typedef {{
 *   path: string;
 *   content: string;
 *   truncated?: boolean;
 *   isImage?: boolean;
 *   mimeType?: string;
 * }} FilePreviewPayload
 *
 * @typedef {{
 *   status: string;
 *   path: string;
 * }} GitStatusFile
 *
 * @typedef {{
 *   available?: boolean;
 *   branch?: string;
 *   files?: GitStatusFile[];
 * }} GitStatusPayload
 *
 * @typedef {{
 *   path?: string;
 *   diff?: string;
 *   oldContent?: string;
 *   newContent?: string;
 * }} GitDiffPayload
 *
 * @typedef {{
 *   patchId?: string;
 *   path?: string;
 *   oldContent?: string;
 *   newContent?: string;
 *   description?: string;
 * }} PatchDiffPayload
 *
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
 *   source?: string | null;
 *   count?: number;
 *   warnings?: string[];
 * }} DeclarativeHooksStatus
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
 * 计算并格式化 Prompt 缓存命中率（百分比）。
 *
 * @param {number} prompt 总输入 token 数
 * @param {number} cached 命中缓存的 token 数
 * @returns {string}
 */
export function formatCacheHitRate(prompt, cached) {
  if (typeof prompt !== 'number' || !Number.isFinite(prompt) || prompt <= 0) {
    return '—';
  }
  if (typeof cached !== 'number' || !Number.isFinite(cached) || cached <= 0) {
    return '0%';
  }
  const ratio = Math.min(1, Math.max(0, cached / prompt));
  const pct = Math.round(ratio * 1000) / 10;
  return (Number.isInteger(pct) ? String(pct) : pct.toFixed(1)) + '%';
}

/**
 * 提取路径末段文件名（兼容 POSIX `/` 与 Windows `\`）。
 *
 * @param {string | null | undefined} filePath
 * @returns {string}
 */
function basenameOf(filePath) {
  const normalized = String(filePath || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  if (!normalized) return '';
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

/**
 * 格式化耗时（毫秒 → `ms` / `s`）。
 *
 * @param {number | null | undefined} ms
 * @returns {string}
 */
function formatDurationMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * 归一化 Git 单文件状态码，返回展示标签与 CSS 后缀。
 *
 * @param {string | null | undefined} rawStatus
 * @returns {{ label: string, cls: string }}
 */
function normalizeGitStatus(rawStatus) {
  const s = String(rawStatus || '').trim();
  if (!s || s === '??' || s.includes('?')) return { label: '?', cls: 'status-untracked' };
  if (s.includes('D')) return { label: 'D', cls: 'status-deleted' };
  if (s.includes('A')) return { label: 'A', cls: 'status-added' };
  if (s.includes('R')) return { label: 'R', cls: 'status-renamed' };
  if (s.includes('M')) return { label: 'M', cls: 'status-modified' };
  return { label: s.slice(0, 2), cls: 'status-other' };
}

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

  /** @type {Map<string, FileTreeEntry[]>} */
  const dirCache = new Map();
  /** @type {Set<string>} */
  const expandedDirs = new Set();
  /** @type {Set<string>} */
  const loadingDirs = new Set();
  /** @type {Map<string, { task: string; focusPath?: string }>} */
  const activeSubagents = new Map();
  /**
   * @type {Map<
   *   string,
   *   { entry: HTMLElement; body: HTMLElement; badge: HTMLElement; dur: HTMLElement; hasStreamed: boolean }
   * >}
   */
  const terminalBlocks = new Map();

  let terminalSeq = 0;
  let activeTerminalRunId = '';
  let selectedFilePath = '';
  let selectedGitPath = '';
  let activeTab = 'files';
  /** @type {FilePreviewPayload | null} */
  let currentPreview = null;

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
   * 切换右栏 3 个面板：`files` / `changes` / `trace`。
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
      renderCostCards();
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
  // 工作区标识与初始化同步
  // -------------------------------------------------------------------------

  /** @type {string} */
  let currentWorkspaceRoot = '';
  /** @type {Array<{ path: string, name?: string, lastUsedAt?: number }>} */
  let recentWorkspaces = [];

  /** @param {string} name */
  function fileIconKind(name) {
    const lower = String(name || '').toLowerCase();
    if (lower.endsWith('.ts') || lower.endsWith('.tsx')) return 'ts';
    if (
      lower.endsWith('.js') ||
      lower.endsWith('.jsx') ||
      lower.endsWith('.mjs') ||
      lower.endsWith('.cjs')
    )
      return 'js';
    if (lower.endsWith('.json') || lower.endsWith('.yaml') || lower.endsWith('.yml')) return 'json';
    if (lower.endsWith('.md') || lower.endsWith('.txt')) return 'md';
    if (lower.endsWith('.css') || lower.endsWith('.scss') || lower.endsWith('.html'))
      return 'style';
    return 'file';
  }

  /**
   * 创建紧凑 IDE 风格 SVG 图标（不使用 innerHTML，纯 DOM 构造）。
   *
   * @param {'chev' | 'folder' | 'folder-open' | 'file'} kind
   * @param {string} [extraClass]
   */
  function createTreeSvg(kind, extraClass) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', kind === 'chev' ? '12' : '14');
    svg.setAttribute('height', kind === 'chev' ? '12' : '14');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    svg.setAttribute('class', extraClass || '');

    const p = document.createElementNS(ns, 'path');
    p.setAttribute('fill', 'none');
    p.setAttribute('stroke', 'currentColor');
    p.setAttribute('stroke-linecap', 'round');
    p.setAttribute('stroke-linejoin', 'round');

    if (kind === 'chev') {
      p.setAttribute('stroke-width', '1.5');
      p.setAttribute('d', 'M6 4l4 4-4 4');
    } else if (kind === 'folder-open') {
      p.setAttribute('stroke-width', '1.3');
      p.setAttribute(
        'd',
        'M2 4.5A1.2 1.2 0 0 1 3.2 3.3h2.7l1.2 1.3h5.7a1.2 1.2 0 0 1 1.2 1.2v.7H3.3L2 12V4.5z' +
          'm1.3 2h10.7l-1.1 5.3a1 1 0 0 1-1 .8H2.8a.8.8 0 0 1-.8-1l1.3-5.1z',
      );
    } else if (kind === 'folder') {
      p.setAttribute('stroke-width', '1.3');
      p.setAttribute(
        'd',
        'M2 4.5A1.2 1.2 0 0 1 3.2 3.3h2.7l1.2 1.3h5.7A1.2 1.2 0 0 1 14 5.8v5.7a1.2 1.2 0 0 1-1.2 1.2' +
          'H3.2A1.2 1.2 0 0 1 2 11.5v-7z',
      );
    } else {
      p.setAttribute('stroke-width', '1.3');
      p.setAttribute(
        'd',
        'M4 2.5h5.2L12.5 5.8v7.7a1 1 0 0 1-1 1h-7.5a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1zm5 0v3.3h3.5',
      );
    }
    svg.appendChild(p);
    return svg;
  }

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
    renderCostCards();
  }

  // -------------------------------------------------------------------------
  // Tab 1：文件浏览器与一键 @ 引用
  // -------------------------------------------------------------------------

  /**
   * 递归渲染目录树节点到 `#wb-file-tree`（IDE 风格紧凑水平行）。
   *
   * @param {DocumentFragment} frag
   * @param {FileTreeEntry[]} entries
   * @param {number} depth
   */
  function appendTreeEntries(frag, entries, depth) {
    for (const entry of entries) {
      if (!entry || typeof entry.path !== 'string') continue;
      const isDir = entry.kind === 'dir';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = isDir
        ? 'wb-tree-row wb-tree-dir'
        : `wb-tree-row wb-tree-file${entry.path === selectedFilePath ? ' active' : ''}`;
      btn.dataset.path = entry.path;
      btn.dataset.kind = isDir ? 'dir' : 'file';
      btn.dataset.depth = String(depth);
      btn.title = entry.path;
      btn.style.paddingLeft = `${depth * 14 + 8}px`;

      if (isDir) {
        const expanded = expandedDirs.has(entry.path);
        btn.setAttribute('aria-expanded', expanded ? 'true' : 'false');

        const chev = document.createElement('span');
        chev.className = `wb-tree-chev${expanded ? ' expanded' : ''}`;
        chev.appendChild(createTreeSvg('chev'));

        const icon = document.createElement('span');
        icon.className = 'wb-tree-icon wb-tree-icon-folder';
        icon.appendChild(createTreeSvg(expanded ? 'folder-open' : 'folder'));

        const nameSpan = document.createElement('span');
        nameSpan.className = 'wb-tree-name';
        nameSpan.textContent = entry.name || basenameOf(entry.path);
        btn.append(chev, icon, nameSpan);

        btn.addEventListener('click', () => {
          if (expandedDirs.has(entry.path)) {
            expandedDirs.delete(entry.path);
            renderFileTreeDom();
            return;
          }
          expandedDirs.add(entry.path);
          if (!dirCache.has(entry.path)) {
            loadingDirs.add(entry.path);
            post({ kind: 'web.fs.list', dir: entry.path });
          }
          renderFileTreeDom();
        });

        frag.appendChild(btn);

        if (expanded) {
          if (loadingDirs.has(entry.path) && !dirCache.has(entry.path)) {
            const loadingEl = document.createElement('div');
            loadingEl.className = 'wb-tree-loading muted';
            loadingEl.style.paddingLeft = `${(depth + 1) * 14 + 24}px`;
            loadingEl.textContent = '加载中…';
            frag.appendChild(loadingEl);
          } else {
            const children = dirCache.get(entry.path) || [];
            appendTreeEntries(frag, children, depth + 1);
          }
        }
      } else {
        const spacer = document.createElement('span');
        spacer.className = 'wb-tree-spacer';
        spacer.setAttribute('aria-hidden', 'true');

        const fKind = fileIconKind(entry.name || entry.path);
        const icon = document.createElement('span');
        icon.className = `wb-tree-icon wb-tree-icon-${fKind}`;
        icon.appendChild(createTreeSvg('file'));

        const nameSpan = document.createElement('span');
        nameSpan.className = 'wb-tree-name';
        nameSpan.textContent = entry.name || basenameOf(entry.path);
        btn.append(spacer, icon, nameSpan);

        btn.addEventListener('click', () => {
          selectedFilePath = entry.path;
          renderFileTreeDom();
          post({ kind: 'web.fs.read', path: entry.path });
        });

        frag.appendChild(btn);
      }
    }
  }

  function renderFileTreeDom() {
    const treeEl = byId('wb-file-tree');
    if (!treeEl) return;
    treeEl.textContent = '';

    const rootEntries = dirCache.get('') || [];
    if (rootEntries.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'wb-empty muted';
      empty.textContent = '（工作区目录为空）';
      treeEl.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    appendTreeEntries(frag, rootEntries, 0);
    treeEl.appendChild(frag);
  }

  /**
   * 渲染目录树（支持根目录全量刷新与子目录懒加载）。
   *
   * @param {{ dir?: string, entries?: FileTreeEntry[] } | null | undefined} payload
   */
  function renderFileList(payload) {
    const dir = payload && typeof payload.dir === 'string' ? payload.dir : '';
    const entries = payload && Array.isArray(payload.entries) ? payload.entries : [];
    dirCache.set(dir, entries);
    loadingDirs.delete(dir);
    if (dir !== '') {
      expandedDirs.add(dir);
    }
    renderFileTreeDom();
  }

  /**
   * 渲染文件只读预览（文本代码或图片）。
   *
   * @param {FilePreviewPayload | null | undefined} payload
   */
  function renderFilePreview(payload) {
    if (!payload || typeof payload.path !== 'string') return;
    currentPreview = {
      path: payload.path,
      content: typeof payload.content === 'string' ? payload.content : '',
      truncated: Boolean(payload.truncated),
      isImage: Boolean(payload.isImage),
      mimeType: typeof payload.mimeType === 'string' ? payload.mimeType : undefined,
    };

    const previewBox = byId('wb-file-preview');
    if (previewBox) previewBox.hidden = false;

    const titleEl = byId('wb-file-preview-title');
    if (titleEl) {
      titleEl.textContent = currentPreview.path;
      titleEl.title = currentPreview.path;
    }

    const btnMentionFile = /** @type {HTMLButtonElement | null} */ (byId('wb-btn-mention-file'));
    if (btnMentionFile) {
      btnMentionFile.disabled = !currentPreview.path;
    }

    const bodyEl = byId('wb-file-preview-body') || previewBox;
    if (!bodyEl) return;
    bodyEl.textContent = '';

    if (currentPreview.isImage) {
      const img = document.createElement('img');
      img.className = 'wb-preview-image';
      img.alt = basenameOf(currentPreview.path) || '图片预览';
      img.src = currentPreview.content.startsWith('data:')
        ? currentPreview.content
        : `data:${currentPreview.mimeType || 'image/png'};base64,${currentPreview.content}`;
      bodyEl.appendChild(img);
    } else {
      const pre = document.createElement('pre');
      pre.className = 'wb-preview-code';
      const code = document.createElement('code');
      code.textContent = currentPreview.content;
      pre.appendChild(code);
      bodyEl.appendChild(pre);

      if (currentPreview.truncated) {
        const note = document.createElement('div');
        note.className = 'wb-preview-truncated muted';
        note.textContent = '（文件较大，已截断显示前段内容）';
        bodyEl.appendChild(note);
      }
    }
  }

  /**
   * 同步刷新输入框上方的 `@` 引用暂存区 DOM（与 `composer.js` 保持一致结构）。
   */
  function refreshMentionStagingDom() {
    if (safeCtx.api && typeof safeCtx.api.renderMentionStaging === 'function') {
      safeCtx.api.renderMentionStaging();
      return;
    }
    const staging = (safeCtx.dom && safeCtx.dom.mentionStaging) || byId('mention-staging');
    if (!staging) return;

    const mentions =
      safeCtx.state && Array.isArray(safeCtx.state.stagedMentions)
        ? safeCtx.state.stagedMentions
        : [];
    staging.textContent = '';
    staging.hidden = mentions.length === 0;

    for (const item of mentions) {
      if (!item) continue;
      const chip = document.createElement('span');
      chip.className = `mention-chip kind-${item.kind || 'file'}`;

      const prefix = item.kind === 'file' ? '' : '@';
      const label = document.createElement('span');
      label.className = 'mention-chip-label';
      label.textContent = prefix + (item.label || '');
      label.title = item.detail || item.label || '';

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'mention-chip-remove';
      del.textContent = '×';
      del.title = `移除 ${item.label || ''}`;
      del.setAttribute('aria-label', `移除引用 ${item.label || ''}`);
      del.addEventListener('click', () => {
        const idx = mentions.findIndex(
          (m) =>
            m &&
            m.kind === item.kind &&
            ((m.id && item.id && m.id === item.id) || (m.path && m.path === item.path)),
        );
        if (idx >= 0) mentions.splice(idx, 1);
        refreshMentionStagingDom();
      });

      chip.append(label, del);
      staging.appendChild(chip);
    }
  }

  /**
   * 将当前预览文件作为 `{ kind: 'file', label, detail, path }` 推入 `ctx.state.stagedMentions`（去重）。
   *
   * @returns {boolean}
   */
  function mentionCurrentFile() {
    if (!currentPreview || !currentPreview.path) return false;
    const filePath = currentPreview.path;
    const label = basenameOf(filePath) || filePath;

    if (!safeCtx.state) safeCtx.state = {};
    if (!Array.isArray(safeCtx.state.stagedMentions)) {
      safeCtx.state.stagedMentions = [];
    }

    const exists = safeCtx.state.stagedMentions.some(
      (m) =>
        m &&
        m.kind === 'file' &&
        (m.path === filePath || m.detail === filePath || m.id === `file:${filePath}`),
    );
    if (!exists) {
      safeCtx.state.stagedMentions.push({
        id: `file:${filePath}`,
        kind: 'file',
        label,
        detail: filePath,
        path: filePath,
      });
    }

    refreshMentionStagingDom();

    const inputEl = (safeCtx.dom && safeCtx.dom.inputEl) || byId('input');
    if (inputEl && typeof inputEl.focus === 'function') {
      inputEl.focus();
    }
    return true;
  }

  // -------------------------------------------------------------------------
  // Tab 2：Git 变更列表 & 内联 Diff 审阅
  // -------------------------------------------------------------------------

  /**
   * 将 `computeLineDiff` 的结果渲染到目标容器，并更新统计节点。
   *
   * @param {HTMLElement | null} bodyEl
   * @param {HTMLElement | null} statsEl
   * @param {import('./webDiff.js').LineDiffResult} diff
   */
  function renderComputedDiff(bodyEl, statsEl, diff) {
    if (statsEl) {
      statsEl.textContent = '';
      const addSpan = document.createElement('span');
      addSpan.className = 'diff-add';
      addSpan.textContent = `+${diff.additions}`;
      const sep = document.createTextNode(' / ');
      const delSpan = document.createElement('span');
      delSpan.className = 'diff-del';
      delSpan.textContent = `-${diff.deletions}`;
      statsEl.append(addSpan, sep, delSpan);
    }

    if (!bodyEl) return;
    bodyEl.textContent = '';

    if (!diff.rows.length) {
      const empty = document.createElement('div');
      empty.className = 'web-diff-empty muted';
      empty.textContent = '（文件内容无变化）';
      bodyEl.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const row of diff.rows) {
      const lineEl = document.createElement('div');
      lineEl.className = `web-diff-row web-diff-row-${row.kind}`;

      const oldLn = document.createElement('span');
      oldLn.className = 'web-diff-ln web-diff-ln-old';
      oldLn.textContent = row.oldLine === null ? '' : String(row.oldLine);

      const newLn = document.createElement('span');
      newLn.className = 'web-diff-ln web-diff-ln-new';
      newLn.textContent = row.newLine === null ? '' : String(row.newLine);

      const sign = document.createElement('span');
      sign.className = 'web-diff-sign';
      sign.textContent = row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' ';

      const code = document.createElement('span');
      code.className = 'web-diff-code';
      code.textContent = row.text;

      lineEl.append(oldLn, newLn, sign, code);
      frag.appendChild(lineEl);
    }
    bodyEl.appendChild(frag);
    bodyEl.scrollTop = 0;
  }

  /**
   * 直接按 unified diff 行（`+` / `-` / `@@`）着色渲染。
   *
   * @param {HTMLElement | null} bodyEl
   * @param {HTMLElement | null} statsEl
   * @param {string} diffText
   */
  function renderUnifiedDiff(bodyEl, statsEl, diffText) {
    const lines = String(diffText || '')
      .replace(/\r\n/g, '\n')
      .split('\n');
    let additions = 0;
    let deletions = 0;

    if (bodyEl) {
      bodyEl.textContent = '';
      const frag = document.createDocumentFragment();
      for (const line of lines) {
        const row = document.createElement('div');
        let kind = 'ctx';
        if (line.startsWith('@@')) {
          kind = 'hunk';
        } else if (line.startsWith('+') && !line.startsWith('+++')) {
          kind = 'add';
          additions += 1;
        } else if (line.startsWith('-') && !line.startsWith('---')) {
          kind = 'del';
          deletions += 1;
        }
        row.className = `web-diff-row web-diff-row-${kind}`;
        const code = document.createElement('span');
        code.className = 'web-diff-code';
        code.textContent = line;
        row.appendChild(code);
        frag.appendChild(row);
      }
      bodyEl.appendChild(frag);
      bodyEl.scrollTop = 0;
    }

    if (statsEl) {
      statsEl.textContent = '';
      const addSpan = document.createElement('span');
      addSpan.className = 'diff-add';
      addSpan.textContent = `+${additions}`;
      const sep = document.createTextNode(' / ');
      const delSpan = document.createElement('span');
      delSpan.className = 'diff-del';
      delSpan.textContent = `-${deletions}`;
      statsEl.append(addSpan, sep, delSpan);
    }
  }

  /**
   * 渲染 Git 分支徽标与变更文件列表。
   *
   * @param {GitStatusPayload | null | undefined} payload
   */
  function renderGitStatus(payload) {
    const available = Boolean(payload && payload.available);
    const branch = payload && typeof payload.branch === 'string' ? payload.branch.trim() : '';
    const files = payload && Array.isArray(payload.files) ? payload.files : [];

    const branchEl = byId('wb-git-branch');
    if (branchEl) {
      if (available) {
        const displayBranch = branch || 'HEAD';
        branchEl.textContent = displayBranch;
        branchEl.title = `当前 Git 分支：${displayBranch}`;
        branchEl.hidden = false;
      } else {
        branchEl.textContent = '';
        branchEl.hidden = true;
      }
    }

    const listEl = byId('wb-git-files');
    if (!listEl) return;
    listEl.textContent = '';

    if (!available) {
      const empty = document.createElement('div');
      empty.className = 'wb-empty muted';
      empty.textContent = '当前目录未检测到 Git 仓库';
      listEl.appendChild(empty);
      return;
    }

    if (files.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'wb-empty muted';
      empty.textContent = '工作区干净，暂无未提交变更';
      listEl.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const item of files) {
      if (!item || typeof item.path !== 'string') continue;
      const statusInfo = normalizeGitStatus(item.status);
      const row = document.createElement('button');
      row.type = 'button';
      row.className = `wb-git-file-item${item.path === selectedGitPath ? ' active' : ''}`;
      row.dataset.path = item.path;
      row.dataset.status = statusInfo.label;
      row.title = `${statusInfo.label} ${item.path}`;

      const badge = document.createElement('span');
      badge.className = `wb-git-status-badge ${statusInfo.cls}`;
      badge.textContent = statusInfo.label;

      const pathSpan = document.createElement('span');
      pathSpan.className = 'wb-git-file-path';
      pathSpan.textContent = item.path;

      row.append(badge, pathSpan);
      row.addEventListener('click', () => {
        selectedGitPath = item.path;
        for (const el of listEl.querySelectorAll('.wb-git-file-item')) {
          el.classList.toggle('active', /** @type {HTMLElement} */ (el).dataset.path === item.path);
        }
        post({ kind: 'web.git.diff', path: item.path });
      });
      frag.appendChild(row);
    }
    listEl.appendChild(frag);
  }

  /**
   * 渲染 Git 文件变更 Diff 到 `#wb-inline-diff`。
   *
   * @param {GitDiffPayload | null | undefined} payload
   */
  function renderGitDiff(payload) {
    const box = byId('wb-inline-diff');
    const titleEl = byId('wb-inline-diff-title');
    const statsEl = byId('wb-inline-diff-stats');
    const actionsEl = byId('wb-inline-diff-actions');
    const bodyEl = byId('wb-inline-diff-body') || box;

    if (box) box.hidden = false;
    if (actionsEl) {
      actionsEl.textContent = '';
      actionsEl.hidden = true;
    }

    const filePath =
      payload && typeof payload.path === 'string' && payload.path ? payload.path : 'Diff';
    if (titleEl) {
      titleEl.textContent = filePath;
      titleEl.title = filePath;
    }

    const hasContents =
      payload && (typeof payload.oldContent === 'string' || typeof payload.newContent === 'string');
    if (hasContents) {
      const diff = computeLineDiff(payload.oldContent ?? '', payload.newContent ?? '');
      renderComputedDiff(bodyEl, statsEl, diff);
      return;
    }

    const rawDiff = payload && typeof payload.diff === 'string' ? payload.diff : '';
    if (rawDiff.trim()) {
      renderUnifiedDiff(bodyEl, statsEl, rawDiff);
      return;
    }

    if (statsEl) statsEl.textContent = '';
    if (bodyEl) {
      bodyEl.textContent = '';
      const empty = document.createElement('div');
      empty.className = 'web-diff-empty muted';
      empty.textContent = '（无 Diff 内容）';
      bodyEl.appendChild(empty);
    }
  }

  /**
   * 在右栏内联审阅 Agent 补丁 Diff（自动展开右栏并切到 `changes` Tab，不遮挡中栏对话流）。
   * 若页面不存在右栏内联 Diff 容器则返回 `false`，供调用方回落弹窗。
   *
   * @param {PatchDiffPayload | null | undefined} patch
   * @returns {boolean}
   */
  function openInlinePatchDiff(patch) {
    if (!patch) return false;
    const box = byId('wb-inline-diff');
    const bodyEl = byId('wb-inline-diff-body') || box;
    if (!box || !bodyEl) return false;

    setRightCollapsed(false);
    activateTab('changes');
    box.hidden = false;

    const patchId = typeof patch.patchId === 'string' ? patch.patchId : '';
    const fileLabel = typeof patch.path === 'string' && patch.path ? patch.path : '未命名文件';

    const titleEl = byId('wb-inline-diff-title');
    if (titleEl) {
      titleEl.textContent = fileLabel;
      titleEl.title = fileLabel;
    }

    const statsEl = byId('wb-inline-diff-stats');
    const diff = computeLineDiff(patch.oldContent, patch.newContent);
    renderComputedDiff(bodyEl, statsEl, diff);

    const actionsEl = byId('wb-inline-diff-actions');
    if (actionsEl) {
      actionsEl.textContent = '';
      actionsEl.hidden = false;

      const btnAccept = document.createElement('button');
      btnAccept.type = 'button';
      btnAccept.className = 'btn-primary wb-patch-accept';
      btnAccept.textContent = '应用此补丁';
      btnAccept.disabled = !patchId;

      const btnReject = document.createElement('button');
      btnReject.type = 'button';
      btnReject.className = 'btn-danger wb-patch-reject';
      btnReject.textContent = '拒绝此补丁';
      btnReject.disabled = !patchId;

      const statusSpan = document.createElement('span');
      statusSpan.className = 'wb-patch-action-status muted';

      btnAccept.addEventListener('click', () => {
        if (!patchId) return;
        btnAccept.disabled = true;
        btnReject.disabled = true;
        statusSpan.textContent = '已发送应用请求';
        post({ kind: 'patch.accept', patchId });
      });

      btnReject.addEventListener('click', () => {
        if (!patchId) return;
        btnAccept.disabled = true;
        btnReject.disabled = true;
        statusSpan.textContent = '已发送拒绝请求';
        post({ kind: 'patch.reject', patchId });
      });

      actionsEl.append(btnAccept, btnReject, statusSpan);
    }

    return true;
  }

  // -------------------------------------------------------------------------
  // Tab 3：成本 & 迹线看板（4 张紧凑指标卡）
  // -------------------------------------------------------------------------

  /**
   * 渲染 4 张紧凑指标卡：总 Token（区分 `≈` 估算与精确）、缓存命中率、模型调用次数、工具成功率与平均耗时。
   *
   * @param {import('../usageSummary.ts').UsageSummary | Record<string, any> | null | undefined} [summary]
   */
  function renderCostCards(summary) {
    const container = byId('wb-cost-cards');
    const inlineEl = byId('wb-inline-metrics');
    if (!container && !inlineEl) return;

    const records =
      safeCtx.state && Array.isArray(safeCtx.state.trajectoryRecords)
        ? safeCtx.state.trajectoryRecords
        : safeCtx.state && Array.isArray(safeCtx.state.usageRecords)
          ? safeCtx.state.usageRecords
          : [];
    const s = summary && typeof summary === 'object' ? summary : summarizeTrajectory(records);

    const calls = typeof s.calls === 'number' && Number.isFinite(s.calls) ? s.calls : 0;
    const prompt = typeof s.prompt === 'number' && Number.isFinite(s.prompt) ? s.prompt : 0;
    const completion =
      typeof s.completion === 'number' && Number.isFinite(s.completion) ? s.completion : 0;
    const total = typeof s.total === 'number' && Number.isFinite(s.total) ? s.total : 0;
    const cached = typeof s.cached === 'number' && Number.isFinite(s.cached) ? s.cached : 0;
    const estimated = Boolean(s.estimated);

    const toolCalls =
      s.tools && typeof s.tools.calls === 'number' && Number.isFinite(s.tools.calls)
        ? s.tools.calls
        : 0;
    const toolFailures =
      s.tools && typeof s.tools.failures === 'number' && Number.isFinite(s.tools.failures)
        ? s.tools.failures
        : 0;
    const toolSuccesses = Math.max(0, toolCalls - toolFailures);
    const toolAvgMs =
      s.tools && typeof s.tools.avgMs === 'number' && Number.isFinite(s.tools.avgMs)
        ? s.tools.avgMs
        : null;

    const tokenValue = total > 0 ? `${estimated ? '≈' : ''}${formatTokens(total)}` : '0';
    const tokenSub =
      total > 0
        ? `${estimated ? '本地估算' : '精确计数'} · 入 ${formatTokens(prompt)} / 出 ${formatTokens(completion)}`
        : '尚无 Token 消耗';

    const cacheValue = formatCacheHitRate(prompt, cached);
    const cacheSub = cached > 0 ? `命中 ${formatTokens(cached)} tok` : '暂无缓存命中';

    const callsValue = `${calls} 次`;
    const callsSub = calls > 0 ? '本场模型调用累计' : '尚未调用模型';

    const toolValue = toolCalls > 0 ? `${Math.round((toolSuccesses / toolCalls) * 100)}%` : '—';
    const toolSub =
      toolCalls > 0
        ? `${toolSuccesses}/${toolCalls} 成功 · 均耗 ${formatDurationMs(toolAvgMs)}`
        : '暂无工具调用';

    // 1. 聊天框下方状态行（#meta-bar）紧凑单行指标
    if (inlineEl) {
      inlineEl.textContent = '';
      inlineEl.title =
        `总 Token：${tokenValue}（${tokenSub}）\n缓存命中率：${cacheValue}（${cacheSub}）\n` +
        `模型调用：${callsValue} · 工具：${toolSub}\n点击展开右侧执行迹线`;

      /**
       * @param {string} metricKey
       * @param {string} label
       * @param {string} value
       * @param {boolean} [highlight]
       */
      const makeInlineItem = (metricKey, label, value, highlight) => {
        const item = document.createElement('span');
        item.className = `wb-inline-metric${highlight ? ' highlight' : ''}`;
        item.dataset.metric = metricKey;
        const lbl = document.createElement('span');
        lbl.className = 'wb-inline-metric-label';
        lbl.textContent = label;
        const val = document.createElement('span');
        val.className = 'wb-inline-metric-val mono';
        val.textContent = value;
        item.append(lbl, val);
        return item;
      };

      const fragInline = document.createDocumentFragment();
      fragInline.appendChild(makeInlineItem('tokens', 'Token', tokenValue));
      fragInline.appendChild(makeInlineItem('cache', '缓存命中', cacheValue, cached > 0));
      if (calls > 0) {
        fragInline.appendChild(makeInlineItem('calls', '调用', `${calls}`));
      }
      if (toolCalls > 0) {
        fragInline.appendChild(makeInlineItem('tools', '工具', `${toolSuccesses}/${toolCalls}`));
      }
      inlineEl.appendChild(fragInline);
    }

    // 2. 若 DOM 中存在传统指标卡容器（如测试夹具），保持兼容渲染
    if (!container) return;

    /** @type {Array<{ key: string, label: string, value: string, sub: string }>} */
    const cards = [
      { key: 'tokens', label: '总 Token', value: tokenValue, sub: tokenSub },
      { key: 'cache', label: '缓存命中率', value: cacheValue, sub: cacheSub },
      { key: 'calls', label: '模型调用', value: callsValue, sub: callsSub },
      { key: 'tools', label: '工具成功率', value: toolValue, sub: toolSub },
    ];

    container.textContent = '';
    const frag = document.createDocumentFragment();
    for (const c of cards) {
      const card = document.createElement('div');
      card.className = 'wb-cost-card';
      card.dataset.metric = c.key;

      const labelEl = document.createElement('div');
      labelEl.className = 'wb-cost-label';
      labelEl.textContent = c.label;

      const valEl = document.createElement('div');
      valEl.className = 'wb-cost-value';
      valEl.textContent = c.value;

      const subEl = document.createElement('div');
      subEl.className = 'wb-cost-sub muted';
      subEl.textContent = c.sub;

      card.append(labelEl, valEl, subEl);
      frag.appendChild(card);
    }
    container.appendChild(frag);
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
  // Tab 4：受控工程终端、运行时服务槽与轨迹导出（Spec 007）
  // -------------------------------------------------------------------------

  function clearTerminal() {
    terminalBlocks.clear();
    activeTerminalRunId = '';
    const logEl = byId('wb-terminal-log');
    if (!logEl) return;
    logEl.textContent = '';
    const empty = document.createElement('div');
    empty.className = 'wb-pane-empty muted';
    empty.textContent = '等待命令流或点击「运行校验」执行受控工程检查';
    logEl.appendChild(empty);
  }

  /**
   * 去除终端空态提示并限制最大输出块数量，防止长会话 DOM 膨胀。
   *
   * @param {HTMLElement} logEl
   */
  function pruneTerminalContainer(logEl) {
    const emptyEl = logEl.querySelector('.wb-pane-empty');
    if (emptyEl) emptyEl.remove();
    while (logEl.children.length >= MAX_TERMINAL_ENTRIES) {
      const first = /** @type {HTMLElement | null} */ (logEl.firstElementChild);
      if (!first) break;
      const staleId = first.dataset.termId;
      if (staleId) terminalBlocks.delete(staleId);
      first.remove();
    }
  }

  /**
   * 向受控工程终端 `#wb-terminal-log` 追加或更新流式命令输出块。
   *
   * @param {string | {
   *   id?: string;
   *   tool?: string;
   *   command?: string;
   *   text?: string;
   *   stream?: string;
   *   done?: boolean;
   *   ok?: boolean;
   *   durationMs?: number;
   * }} chunk
   */
  function appendTerminalChunk(chunk) {
    const logEl = byId('wb-terminal-log');
    if (!logEl) return;

    const data = typeof chunk === 'string' ? { text: chunk } : chunk || {};
    const id =
      typeof data.id === 'string' && data.id.trim() ? data.id.trim() : `term-${(terminalSeq += 1)}`;
    const text = typeof data.text === 'string' ? data.text : '';

    let block = terminalBlocks.get(id);
    if (!block) {
      pruneTerminalContainer(logEl);

      const entry = document.createElement('div');
      entry.className = 'wb-term-entry';
      entry.dataset.termId = id;

      const head = document.createElement('div');
      head.className = 'wb-term-head';

      const cmdEl = document.createElement('span');
      cmdEl.className = 'wb-term-cmd mono';
      const titleText =
        (typeof data.command === 'string' && data.command.trim()) ||
        (typeof data.tool === 'string' && data.tool.trim()) ||
        'command';
      cmdEl.textContent = titleText;
      cmdEl.title = titleText;

      const durEl = document.createElement('span');
      durEl.className = 'wb-term-dur mono';

      const badge = document.createElement('span');
      badge.className = 'wb-term-badge running';
      badge.textContent = '运行中';

      head.appendChild(cmdEl);
      head.appendChild(durEl);
      head.appendChild(badge);

      const body = document.createElement('pre');
      body.className = 'wb-term-body mono';

      entry.appendChild(head);
      entry.appendChild(body);
      logEl.appendChild(entry);

      block = { entry, body, badge, dur: durEl, hasStreamed: false };
      terminalBlocks.set(id, block);
    }

    if (text) {
      block.body.textContent = `${block.body.textContent || ''}${text}`;
      block.hasStreamed = true;
    }

    if (typeof data.durationMs === 'number' && Number.isFinite(data.durationMs)) {
      block.dur.textContent = formatDurationMs(data.durationMs);
    }

    if (data.done) {
      const ok = data.ok !== false;
      block.badge.className = ok ? 'wb-term-badge ok' : 'wb-term-badge fail';
      block.badge.textContent = ok ? '通过' : '失败';
      block.entry.dataset.status = ok ? 'ok' : 'fail';
      if (!block.body.textContent) {
        block.body.textContent = ok ? '（无输出）' : '（执行失败，无输出）';
      }
    }

    logEl.scrollTop = logEl.scrollHeight;
  }

  /**
   * 渲染 `web.verify.result` 工程校验结果到 `#wb-terminal-log`。
   *
   * @param {{
   *   ok?: boolean;
   *   digest?: string;
   *   results?: Array<{
   *     name?: string;
   *     command?: string;
   *     ok?: boolean;
   *     output?: string;
   *     durationMs?: number;
   *   }>;
   * } | null | undefined} payload
   */
  function renderVerifyResult(payload) {
    const btnVerify = /** @type {HTMLButtonElement | null} */ (byId('wb-btn-verify-run'));
    if (btnVerify) btnVerify.disabled = false;

    const data = payload && typeof payload === 'object' ? payload : {};
    const results = Array.isArray(data.results) ? data.results : [];
    const batchId = `verify-${(terminalSeq += 1)}`;

    if (results.length === 0) {
      const digest =
        typeof data.digest === 'string' && data.digest.trim()
          ? data.digest.trim()
          : data.ok
            ? '工程校验通过'
            : '未探测到可执行的安全校验命令';
      appendTerminalChunk({
        id: batchId,
        command: 'verify_checks',
        text: digest,
        done: true,
        ok: Boolean(data.ok),
      });
      return;
    }

    for (let i = 0; i < results.length; i += 1) {
      const item = results[i] || {};
      const label = [item.name, item.command].filter(Boolean).join(' · ') || `校验 #${i + 1}`;
      appendTerminalChunk({
        id: `${batchId}-${i}`,
        tool: 'verify_checks',
        command: label,
        text: typeof item.output === 'string' ? item.output : '',
        done: true,
        ok: item.ok !== false,
        durationMs: item.durationMs,
      });
    }
  }

  /**
   * 渲染 `web.services.status` 返回的运行时服务槽、校验项与沙箱状态。
   *
   * @param {{
   *   workspaceRoot?: string;
   *   harnessConfigSource?: string | null;
   *   harnessWarnings?: string[];
   *   protectedPaths?: string[];
   *   verifyCommands?: Array<{ name?: string; command?: string; source?: string }>;
   *   sandboxMode?: string;
   *   sandboxWarnings?: string[];
   *   worktreeSupported?: boolean;
   *   agent?: string;
   *   model?: string;
   *   registeredHooks?: string[];
   *   declarativeHooks?: DeclarativeHooksStatus | null;
   *   slots?: Array<{ name?: string; label?: string; status?: string; count?: number }>;
   * } | null | undefined} payload
   */
  function renderServicesStatus(payload) {
    const listEl = byId('wb-services-list');
    if (!listEl) return;
    listEl.textContent = '';

    const data = payload && typeof payload === 'object' ? payload : {};

    // 1. 紧凑运行态概览（Agent/模型、沙箱、Worktree、Harness 配置来源）
    const metaGrid = document.createElement('div');
    metaGrid.className = 'wb-svc-meta-grid';
    /** @type {Array<[string, string]>} */
    const metaPairs = [
      [
        '沙箱隔离',
        typeof data.sandboxMode === 'string' && data.sandboxMode ? data.sandboxMode : 'none',
      ],
      ['Worktree', data.worktreeSupported ? '支持' : '不可用'],
      [
        'Agent / 模型',
        [data.agent, data.model].filter((v) => typeof v === 'string' && v.trim()).join(' · ') ||
          '—',
      ],
      [
        'Harness 配置',
        typeof data.harnessConfigSource === 'string' && data.harnessConfigSource
          ? basenameOf(data.harnessConfigSource)
          : '默认规则',
      ],
    ];
    for (const [label, value] of metaPairs) {
      const card = document.createElement('div');
      card.className = 'wb-svc-meta-card';
      const labelEl = document.createElement('span');
      labelEl.className = 'wb-svc-meta-label';
      labelEl.textContent = label;
      const valEl = document.createElement('span');
      valEl.className = 'wb-svc-meta-value';
      valEl.textContent = value;
      valEl.title = value;
      card.appendChild(labelEl);
      card.appendChild(valEl);
      metaGrid.appendChild(card);
    }
    listEl.appendChild(metaGrid);

    // 2. 扩展槽健康列表
    const slots = Array.isArray(data.slots) ? data.slots : [];
    if (slots.length > 0) {
      const slotWrap = document.createElement('div');
      const title = document.createElement('div');
      title.className = 'wb-svc-group-title';
      title.textContent = '扩展槽状态';
      slotWrap.appendChild(title);

      const slotsEl = document.createElement('div');
      slotsEl.className = 'wb-svc-slots';
      for (const slot of slots) {
        if (!slot || typeof slot !== 'object') continue;
        const row = document.createElement('div');
        row.className = 'wb-svc-slot';
        if (slot.name) row.dataset.slot = String(slot.name);

        const dot = document.createElement('span');
        const status =
          slot.status === 'ready' ||
          slot.status === 'idle' ||
          slot.status === 'degraded' ||
          slot.status === 'disabled'
            ? slot.status
            : 'idle';
        dot.className = `wb-svc-dot ${status}`;
        dot.title = status;

        const labelEl = document.createElement('span');
        labelEl.className = 'wb-svc-slot-label';
        labelEl.textContent =
          (typeof slot.label === 'string' && slot.label) ||
          (typeof slot.name === 'string' && slot.name) ||
          'slot';

        row.appendChild(dot);
        row.appendChild(labelEl);

        if (typeof slot.count === 'number' && Number.isFinite(slot.count)) {
          const countEl = document.createElement('span');
          countEl.className = 'wb-svc-slot-count';
          countEl.textContent = String(slot.count);
          row.appendChild(countEl);
        }

        slotsEl.appendChild(row);
      }
      slotWrap.appendChild(slotsEl);
      listEl.appendChild(slotWrap);
    }

    // 3. 探测到的校验项
    const verifyCommands = Array.isArray(data.verifyCommands) ? data.verifyCommands : [];
    const verifyWrap = document.createElement('div');
    const verifyTitle = document.createElement('div');
    verifyTitle.className = 'wb-svc-group-title';
    verifyTitle.textContent = `已探测校验项 (${verifyCommands.length})`;
    verifyWrap.appendChild(verifyTitle);

    if (verifyCommands.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'muted';
      empty.textContent = '当前工作区未探测到校验脚本';
      verifyWrap.appendChild(empty);
    } else {
      const verifyList = document.createElement('div');
      verifyList.className = 'wb-svc-verify-list';
      for (const vc of verifyCommands) {
        if (!vc || typeof vc !== 'object') continue;
        const row = document.createElement('div');
        row.className = 'wb-svc-verify-item';
        const nameEl = document.createElement('span');
        nameEl.className = 'wb-svc-verify-name';
        nameEl.textContent = typeof vc.name === 'string' && vc.name ? vc.name : 'check';
        const cmdEl = document.createElement('span');
        cmdEl.className = 'wb-svc-verify-cmd';
        cmdEl.textContent = typeof vc.command === 'string' ? vc.command : '';
        cmdEl.title = cmdEl.textContent;
        row.appendChild(nameEl);
        row.appendChild(cmdEl);
        verifyList.appendChild(row);
      }
      verifyWrap.appendChild(verifyList);
    }
    listEl.appendChild(verifyWrap);

    // 4. 声明式钩子状态（.codehelm/hooks.json）
    if (data.declarativeHooks && typeof data.declarativeHooks === 'object') {
      const decl = data.declarativeHooks;
      const hookCount =
        typeof decl.count === 'number' && Number.isFinite(decl.count) && decl.count >= 0
          ? Math.floor(decl.count)
          : 0;
      const hookSource =
        typeof decl.source === 'string' && decl.source.trim() ? decl.source.trim() : '';
      const hookWarnings = Array.isArray(decl.warnings)
        ? decl.warnings.filter((w) => typeof w === 'string' && w.trim())
        : [];
      const registeredHooks = Array.isArray(data.registeredHooks)
        ? data.registeredHooks.filter((h) => typeof h === 'string' && h.trim())
        : [];

      const hooksWrap = document.createElement('div');
      hooksWrap.className = 'wb-svc-hooks-section';

      const hooksTitle = document.createElement('div');
      hooksTitle.className = 'wb-svc-group-title';
      hooksTitle.textContent = '声明式钩子 (.codehelm/hooks.json)';
      hooksWrap.appendChild(hooksTitle);

      const summaryRow = document.createElement('div');
      summaryRow.className = 'wb-svc-slot wb-svc-hooks-summary';

      const dot = document.createElement('span');
      const hookStatus = hookWarnings.length > 0 ? 'degraded' : hookCount > 0 ? 'ready' : 'idle';
      dot.className = `wb-svc-dot ${hookStatus}`;
      dot.title = hookStatus;

      const labelEl = document.createElement('span');
      labelEl.className = 'wb-svc-slot-label';
      if (hookSource) {
        labelEl.textContent = `已加载 ${hookCount} 条 · ${hookSource}`;
        labelEl.title = hookSource;
      } else if (hookCount > 0) {
        labelEl.textContent = `已加载 ${hookCount} 条声明式钩子`;
      } else {
        labelEl.textContent = '未配置 .codehelm/hooks.json';
      }

      const countBadge = document.createElement('span');
      countBadge.className = 'wb-svc-slot-count';
      countBadge.textContent = String(hookCount);

      summaryRow.append(dot, labelEl, countBadge);
      hooksWrap.appendChild(summaryRow);

      if (registeredHooks.length > 0) {
        const namesRow = document.createElement('div');
        namesRow.className = 'wb-svc-hooks-names';
        for (const hName of registeredHooks) {
          const chip = document.createElement('span');
          chip.className = 'wb-svc-hook-chip';
          chip.textContent = hName;
          namesRow.appendChild(chip);
        }
        hooksWrap.appendChild(namesRow);
      }

      if (hookWarnings.length > 0) {
        const hookWarnBox = document.createElement('div');
        hookWarnBox.className = 'wb-svc-warn-box wb-svc-hooks-warn';
        hookWarnBox.textContent = `声明式钩子告警：${hookWarnings.join(' · ')}`;
        hooksWrap.appendChild(hookWarnBox);
      }

      listEl.appendChild(hooksWrap);
    }

    // 5. 警告（沙箱 / Harness）
    const warnings = [
      ...(Array.isArray(data.sandboxWarnings) ? data.sandboxWarnings : []),
      ...(Array.isArray(data.harnessWarnings) ? data.harnessWarnings : []),
    ].filter((w) => typeof w === 'string' && w.trim());

    if (warnings.length > 0) {
      const warnBox = document.createElement('div');
      warnBox.className = 'wb-svc-warn-box';
      warnBox.textContent = warnings.join(' · ');
      listEl.appendChild(warnBox);
    }
  }

  /**
   * 收到 `web.trace.exported` 后通过 Blob + `<a download>` 触发本地下载。
   *
   * @param {{
   *   format?: string;
   *   filename?: string;
   *   content?: string;
   * } | null | undefined} payload
   * @returns {boolean}
   */
  function triggerTraceDownload(payload) {
    if (
      !payload ||
      typeof payload.content !== 'string' ||
      typeof Blob === 'undefined' ||
      typeof URL === 'undefined' ||
      typeof URL.createObjectURL !== 'function'
    ) {
      return false;
    }
    const isJson = payload.format === 'json';
    const filename =
      typeof payload.filename === 'string' && payload.filename.trim()
        ? payload.filename.trim()
        : isJson
          ? 'codehelm-trace.json'
          : 'codehelm-trace.md';
    const mimeType = isJson ? 'application/json;charset=utf-8' : 'text/markdown;charset=utf-8';
    const blob = new Blob([payload.content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    try {
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      link.style.display = 'none';
      document.body.appendChild(link);
      link.click();
      link.remove();
      return true;
    } finally {
      if (typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(url);
      }
    }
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
        renderFileList(params);
        return true;
      case 'web.fs.content':
        renderFilePreview(params);
        return true;
      case 'web.git.status':
        renderGitStatus(params);
        return true;
      case 'web.git.diff':
        renderGitDiff(params);
        return true;
      case 'web.trajectory.summary':
        renderCostCards(params && params.summary ? params.summary : params);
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
        dirCache.clear();
        loadingDirs.clear();
        expandedDirs.clear();
        selectedFilePath = '';
        selectedGitPath = '';
        applyWorkspaceState(params);
        setWorkspacePopoverOpen(false);
        return true;
      case 'web.services.status':
        renderServicesStatus(params);
        return true;
      case 'web.sessions.updated':
        renderActiveSessions(params);
        return true;
      case 'web.verify.result':
        renderVerifyResult(params);
        return true;
      case 'web.trace.exported':
        triggerTraceDownload(params);
        return true;
      case 'tool.started': {
        const tool = params && typeof params.tool === 'string' ? params.tool : '';
        if (!TERMINAL_TOOL_NAMES.has(tool)) return false;
        const callId =
          params && typeof params.callId === 'string' && params.callId
            ? params.callId
            : `tool-${(terminalSeq += 1)}`;
        activeTerminalRunId = callId;
        const command =
          params && params.input && typeof params.input.command === 'string' && params.input.command
            ? params.input.command
            : tool;
        appendTerminalChunk({
          id: callId,
          tool,
          command,
          text: '',
          done: false,
        });
        return true;
      }
      case 'tool.output.delta': {
        const tool = params && typeof params.tool === 'string' ? params.tool : '';
        const callId =
          params && typeof params.callId === 'string' && params.callId
            ? params.callId
            : activeTerminalRunId;
        const isTracked = Boolean(callId && terminalBlocks.has(callId));
        if (!TERMINAL_TOOL_NAMES.has(tool) && !isTracked) return false;
        const delta =
          params && typeof params.delta === 'string'
            ? params.delta
            : params && typeof params.chunk === 'string'
              ? params.chunk
              : params && typeof params.text === 'string'
                ? params.text
                : '';
        if (!delta) return true;
        appendTerminalChunk({
          id: callId || `tool-${(terminalSeq += 1)}`,
          tool: tool || 'bash_execute',
          text: delta,
          stream: params && typeof params.stream === 'string' ? params.stream : 'stdout',
        });
        return true;
      }
      case 'tool.executed': {
        const tool = params && typeof params.tool === 'string' ? params.tool : '';
        const callId =
          params && typeof params.callId === 'string' && params.callId
            ? params.callId
            : activeTerminalRunId;
        const isTracked = Boolean(callId && terminalBlocks.has(callId));
        if (!TERMINAL_TOOL_NAMES.has(tool) && !isTracked) return false;
        const existing = callId ? terminalBlocks.get(callId) : undefined;
        const fallbackText =
          !existing || !existing.hasStreamed
            ? (params && typeof params.output === 'string' && params.output) ||
              (params && typeof params.summary === 'string' && params.summary) ||
              (params && typeof params.error === 'string' && params.error) ||
              ''
            : '';
        appendTerminalChunk({
          id: callId || `tool-${(terminalSeq += 1)}`,
          tool: tool || 'bash_execute',
          text: fallbackText,
          done: true,
          ok: !(params && (params.ok === false || params.error)),
          durationMs:
            params && typeof params.durationMs === 'number' ? params.durationMs : undefined,
        });
        if (callId && callId === activeTerminalRunId) {
          activeTerminalRunId = '';
        }
        return true;
      }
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

  const btnFsRefresh = byId('wb-btn-fs-refresh');
  if (btnFsRefresh) {
    btnFsRefresh.addEventListener('click', () => {
      dirCache.clear();
      loadingDirs.clear();
      post({ kind: 'web.fs.list', dir: '' });
    });
  }

  const btnGitRefresh = byId('wb-btn-git-refresh');
  if (btnGitRefresh) {
    btnGitRefresh.addEventListener('click', () => {
      post({ kind: 'web.git.status' });
    });
  }

  const btnMentionFile = byId('wb-btn-mention-file');
  if (btnMentionFile) {
    btnMentionFile.addEventListener('click', () => {
      mentionCurrentFile();
    });
  }

  const inlineMetricsBtn = byId('wb-inline-metrics');
  if (inlineMetricsBtn) {
    inlineMetricsBtn.addEventListener('click', () => {
      setRightCollapsed(false);
      activateTab('trace');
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

  const btnVerifyRun = /** @type {HTMLButtonElement | null} */ (byId('wb-btn-verify-run'));
  if (btnVerifyRun) {
    btnVerifyRun.addEventListener('click', () => {
      btnVerifyRun.disabled = true;
      post({ kind: 'web.verify.run' });
    });
  }

  const btnTermClear = byId('wb-btn-term-clear');
  if (btnTermClear) {
    btnTermClear.addEventListener('click', () => {
      clearTerminal();
    });
  }

  const btnHooksReload = byId('wb-btn-hooks-reload');
  if (btnHooksReload) {
    btnHooksReload.addEventListener('click', () => {
      post({ kind: 'web.hooks.reload' });
    });
  }

  const btnServicesRefresh = byId('wb-btn-services-refresh');
  if (btnServicesRefresh) {
    btnServicesRefresh.addEventListener('click', () => {
      post({ kind: 'web.services.status' });
    });
  }

  const btnExportMd = byId('wb-btn-export-md');
  if (btnExportMd) {
    btnExportMd.addEventListener('click', () => {
      post({
        kind: 'web.trace.export',
        format: 'markdown',
        sessionId: safeCtx.state ? safeCtx.state.currentSessionId : undefined,
      });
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

  const btnExportJson = byId('wb-btn-export-json');
  if (btnExportJson) {
    btnExportJson.addEventListener('click', () => {
      post({
        kind: 'web.trace.export',
        format: 'json',
        sessionId: safeCtx.state ? safeCtx.state.currentSessionId : undefined,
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
    renderFileList,
    renderFilePreview,
    mentionCurrentFile,
    renderGitStatus,
    renderGitDiff,
    openInlinePatchDiff,
    renderCostCards,
    renderTodoBar,
    appendTerminalChunk,
    clearTerminal,
    renderVerifyResult,
    renderServicesStatus,
    triggerTraceDownload,
    handleWorkbenchEvent,
  };
}

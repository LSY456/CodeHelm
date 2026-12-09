/**
 * 独立 Web 工作台 Tab 1（文件浏览器、代码/图片预览、一键 `@` 引用）与
 * Tab 2（Git 状态、变更 Diff、内联补丁审阅）控制器。
 *
 * 零外部依赖，纯 ESM + JSDoc，严禁使用 `innerHTML`，满足 `tsconfig.web.json` 的 `checkJs` 检查。
 */
import { computeLineDiff } from './webDiff.js';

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
 * @typedef {{
 *   byId: (id: string) => HTMLElement | null;
 *   post: (msg: Record<string, any>) => void;
 *   ctx: Record<string, any>;
 *   setRightCollapsed: (collapsed: boolean) => void;
 *   activateTab: (tabName: string) => void;
 * }} FileAndGitControllerDeps
 */

/**
 * 提取路径末段文件名（兼容 POSIX `/` 与 Windows `\`）。
 *
 * @param {string | null | undefined} filePath
 * @returns {string}
 */
export function basenameOf(filePath) {
  const normalized = String(filePath || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  if (!normalized) return '';
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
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
  if (lower.endsWith('.css') || lower.endsWith('.scss') || lower.endsWith('.html')) return 'style';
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

/**
 * 创建文件浏览器与 Git 变更/内联 Diff 控制器。
 *
 * @param {FileAndGitControllerDeps} deps
 */
export function createFileAndGitController({ byId, post, ctx, setRightCollapsed, activateTab }) {
  const safeCtx = ctx || {};

  /** @type {Map<string, FileTreeEntry[]>} */
  const dirCache = new Map();
  /** @type {Set<string>} */
  const expandedDirs = new Set();
  /** @type {Set<string>} */
  const loadingDirs = new Set();

  let selectedFilePath = '';
  let selectedGitPath = '';
  /** @type {FilePreviewPayload | null} */
  let currentPreview = null;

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

  function resetWorkspaceState() {
    dirCache.clear();
    loadingDirs.clear();
    expandedDirs.clear();
    selectedFilePath = '';
    selectedGitPath = '';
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

  return {
    renderFileList,
    renderFilePreview,
    mentionCurrentFile,
    renderGitStatus,
    renderGitDiff,
    openInlinePatchDiff,
    resetWorkspaceState,
  };
}
